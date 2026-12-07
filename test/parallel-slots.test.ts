import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { makeEnv, job } from './helpers.ts';
import type { Env } from './helpers.ts';
import type { AgentRunSpec } from '../src/agents/runner.ts';
import { WorktreeTamperedError } from '../src/scm/git.ts';

const tamperEvents = (e: Env) => (e.ctx.db.prepare("SELECT COUNT(*) n FROM events WHERE type = 'security.worktree_tampered'").get() as { n: number }).n;
const common = (e: Env) => join(e.ctx.ws.repoDir(e.repo), '.git');

/** Reject if `p` has not settled within `ms` (the timer never keeps the process alive). */
function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} within ${ms} ms`)), ms); timer.unref(); });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** Fake coding agent writing one file per ticket, so parallel branches merge without conflicts. */
async function codeOwnFile(spec: AgentRunSpec) {
  const id = basename(spec.cwd);
  writeFileSync(join(spec.cwd, `${id}.md`), `${id}\n`);
  return { structured: { status: 'completed', summary: `Implemented ${id} (fake)`, filesChanged: [`${id}.md`], testsAdded: [], commandsRun: [], decisions: [], knownLimitations: [] } };
}

/**
 * Regression for the 2026-12-06 incident with two slots on one project: job A merged and its worktree was removed
 * (under the repo lock, snapshot re-saved) while job B's coding agent was running. B's agent sandbox had listed the
 * clone's worktree admin directories when it started and, after the removal, recreated A's as an empty directory
 * (a mount placeholder), outside any lock. The ref snapshot then no longer matched and every later job hit the guard.
 */
test('two jobs on one repo side by side: a worktree removed under a running agent never trips the ref guard', async () => {
  const e = makeEnv({ config: { concurrency: { global: 2 } }, project: { maxConcurrent: 2, validate: ['true'] }, behaviors: { coding: codeOwnFile } });
  const a = await e.tracker.createTicket({ projectKey: 'demo', title: 'First slot', description: '', status: 'ready', priority: 1 });
  await e.cycle();
  const jobA = job(e, a.identifier);
  assert.equal(jobA.status, 'awaiting_merge', jobA.error);
  const adminA = join(common(e), 'worktrees', basename(jobA.worktree));
  assert.ok(existsSync(join(adminA, 'HEAD')));

  // Job B's coding agent: snapshot the admin entries at start (as the sandbox does), hold until A is removed, then
  // recreate the placeholder directories it planned, outside the repo lock.
  let started!: () => void; const agentStarted = new Promise<void>((r) => { started = r; });
  let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
  let recreated = false;
  const b = await e.tracker.createTicket({ projectKey: 'demo', title: 'Second slot', description: '', status: 'ready', priority: 1 });
  e.runner.behaviors.coding = async (spec: AgentRunSpec) => {
    if (basename(spec.cwd) === b.identifier && !recreated) {
      const admin = join(spec.gitReadPaths![0], 'worktrees');
      const seen = readdirSync(admin);
      started();
      await gate;
      for (const name of seen) if (!existsSync(join(admin, name))) { mkdirSync(join(admin, name)); recreated = true; }
    }
    return codeOwnFile(spec);
  };

  // Bounded waits, and B's worker is always released and drained, so a failed assertion ends the test with its own error.
  try {
    await e.orch.tick(); // claims B; its worker runs in the background
    await within(agentStarted, 30_000, "B's coding agent did not start");
    await e.scm.merge(e.repo, jobA.pr_number);
    await e.orch.tick(); // A is done; its worktree is removed while B's agent runs
    assert.equal(job(e, a.identifier).status, 'done');
    assert.equal(existsSync(adminA), false, "A's admin directory was removed");
  } finally {
    release();
    await within(e.orch.drain(Infinity), 60_000, "B's worker did not finish");
  }

  assert.equal(recreated, true, "B's agent recreated A's admin directory outside the lock");
  assert.ok(existsSync(adminA) && readdirSync(adminA).length === 0, 'the stray directory is empty, as observed live');
  const jobB = job(e, b.identifier);
  assert.equal(jobB.status, 'awaiting_merge', `${jobB.blocked_reason ?? ''} ${jobB.error ?? ''}`);
  assert.equal(tamperEvents(e), 0);

  // The next job's worktree creation prunes the stray entry; B is then merged and removed. Still no guard failure.
  const c = await e.tracker.createTicket({ projectKey: 'demo', title: 'Next ticket', description: '', status: 'ready', priority: 1 });
  await e.scm.merge(e.repo, jobB.pr_number);
  await e.cycle();
  assert.equal(job(e, b.identifier).status, 'done');
  assert.equal(job(e, c.identifier).status, 'awaiting_merge', job(e, c.identifier).error);
  assert.equal(existsSync(adminA), false, 'worktree prune removed the stray entry');
  assert.equal(tamperEvents(e), 0);
});

test('concurrent worktree creation, use and removal for two jobs on one repo pass every ref check', async () => {
  const e = makeEnv();
  const ws = e.ctx.ws;
  const lifecycle = async (id: string) => {
    const { path } = await ws.ensureWorktree(e.repo, id, `autodev/${id.toLowerCase()}`, 'main');
    writeFileSync(join(path, 'CHANGES.md'), `${id}\n`);
    assert.equal(await ws.commitAll(path, `${id}: change`), true);
    await ws.verifyAgentWorkspace(path);
    await ws.headSha(path);
    assert.equal(await ws.removeWorktreeIfClean(e.repo, path), true);
  };
  await Promise.all([lifecycle('PAR-A'), lifecycle('PAR-B')]);
  await Promise.all([lifecycle('PAR-C'), lifecycle('PAR-D')]);
  await ws.verifyRefsLocked(e.repo);
});

test('a genuine out-of-band ref change is still caught while two jobs share the clone', async () => {
  const e = makeEnv();
  const ws = e.ctx.ws;
  const [{ path: a }, { path: b }] = await Promise.all([
    ws.ensureWorktree(e.repo, 'OOB-A', 'autodev/oob-a', 'main'),
    ws.ensureWorktree(e.repo, 'OOB-B', 'autodev/oob-b', 'main'),
  ]);
  const head = (await ws.git(a, ['rev-parse', 'HEAD'])).trim();
  writeFileSync(join(common(e), 'refs', 'heads', 'planted'), `${head}\n`);
  for (const p of [a, b]) {
    await assert.rejects(ws.git(p, ['status']), WorktreeTamperedError);
    await assert.rejects(ws.verifyAgentWorkspace(p), WorktreeTamperedError);
  }
  // A legitimate clone command (another job's worktree creation) must not launder it into the snapshot.
  await assert.rejects(ws.ensureWorktree(e.repo, 'OOB-C', 'autodev/oob-c', 'main'), WorktreeTamperedError);
  await assert.rejects(ws.git(b, ['status']), WorktreeTamperedError, 'still detected afterwards');
});

test('worktree admin HEADs stay guarded; only sandbox placeholder entries are ignored', async () => {
  const e = makeEnv();
  const ws = e.ctx.ws;
  const { path: a } = await ws.ensureWorktree(e.repo, 'ADM-A', 'autodev/adm-a', 'main');
  const { path: b } = await ws.ensureWorktree(e.repo, 'ADM-B', 'autodev/adm-b', 'main');
  const admin = join(common(e), 'worktrees');

  // Sandbox leftovers: an empty directory and one holding only a zero-byte placeholder. Neither holds a ref.
  mkdirSync(join(admin, 'GONE-1'));
  mkdirSync(join(admin, 'GONE-2'));
  writeFileSync(join(admin, 'GONE-2', 'config.worktree'), '');
  await ws.git(a, ['status']);
  await ws.verifyAgentWorkspace(b);

  // ...but a HEAD in such an entry is a new worktree ref.
  writeFileSync(join(admin, 'GONE-1', 'HEAD'), 'ref: refs/heads/main\n');
  await assert.rejects(ws.git(a, ['status']), WorktreeTamperedError);
  rmSync(join(admin, 'GONE-1', 'HEAD'));
  await ws.git(a, ['status']);

  // Another tracked worktree's HEAD being rewritten or deleted is caught.
  const headB = join(admin, basename(b), 'HEAD');
  const original = readFileSync(headB, 'utf8');
  writeFileSync(headB, 'ref: refs/heads/main\n');
  await assert.rejects(ws.git(a, ['status']), WorktreeTamperedError);
  rmSync(headB);
  await assert.rejects(ws.git(a, ['status']), WorktreeTamperedError);
  writeFileSync(headB, original);
  await ws.git(a, ['status']);

  // Only the observed placeholder shapes are skipped. A HEAD-less entry with any other metadata is a change.
  const unexpected: [string, (dir: string) => void][] = [
    ['gitdir', (d) => writeFileSync(join(d, 'gitdir'), '/elsewhere/.git\n')],
    ['per-worktree refs', (d) => { mkdirSync(join(d, 'refs', 'bisect'), { recursive: true }); writeFileSync(join(d, 'refs', 'bisect', 'bad'), 'x\n'); }],
    ['non-empty config.worktree', (d) => writeFileSync(join(d, 'config.worktree'), '[core]\n')],
    ['config.worktree link', (d) => symlinkSync('/dev/null', join(d, 'config.worktree'))],
    ['other zero-byte file', (d) => writeFileSync(join(d, 'index'), '')],
    ['subdirectory', (d) => mkdirSync(join(d, 'logs'))],
  ];
  for (const [what, make] of unexpected) {
    const dir = join(admin, 'ODD');
    mkdirSync(dir);
    make(dir);
    await assert.rejects(ws.git(a, ['status']), WorktreeTamperedError, what);
    rmSync(dir, { recursive: true });
    await ws.git(a, ['status']);
  }

  // Links and files are refused, including a link to a missing target.
  symlinkSync(join(e.root, 'missing'), join(admin, 'LINK'));
  await assert.rejects(ws.git(a, ['status']), /not a directory/);
  rmSync(join(admin, 'LINK'));
  writeFileSync(join(admin, 'NOT-A-DIR'), '');
  await assert.rejects(ws.git(a, ['status']), WorktreeTamperedError);
});

test("git's automatic housekeeping finishes inside the locked clone command, not after it", async () => {
  const e = makeEnv();
  const ws = e.ctx.ws;
  const dir = await ws.ensureClone(e.repo);
  // Keep every fetch as a pack and trigger auto-gc after two: by default git detaches that gc, which then rewrites
  // the clone after the command (and the locked snapshot) has finished.
  await ws.git(dir, ['config', 'transfer.unpackLimit', '1']);
  await ws.git(dir, ['config', 'gc.autoPackLimit', '2']);
  const seed = join(e.root, 'seed');
  const packs = () => readdirSync(join(dir, '.git', 'objects', 'pack')).filter((f) => f.endsWith('.pack')).length;
  for (let i = 0; i < 4; i++) {
    writeFileSync(join(seed, 'f.txt'), `${i}\n`);
    execFileSync('git', ['add', 'f.txt'], { cwd: seed });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e.com', 'commit', '-qm', `c${i}`], { cwd: seed });
    execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: seed, stdio: 'pipe' });
    await ws.ensureClone(e.repo); // fetch, under the lock
    assert.ok(packs() <= 2, `fetch ${i + 1} returned with ${packs()} packs: auto-gc did not run in the foreground`);
    await ws.verifyRefsLocked(e.repo);
  }
});
