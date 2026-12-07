import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeEnv, job } from './helpers.ts';
import type { Env } from './helpers.ts';
import { WorktreeTamperedError } from '../src/scm/git.ts';

const common = (e: Env) => join(e.ctx.ws.repoDir(e.repo), '.git');
const snapshotPath = (e: Env) => join(e.ctx.cfg.dataDir, 'git-ref-records', `${createHash('sha256').update(e.repo).digest('hex')}.json`);

/** The ref digest exactly as release 6259861 computed and stored it (an independent copy, not the code under test). */
function writeSnapshotAs6259861(e: Env) {
  const root = common(e);
  const records: string[][] = [];
  const visit = (p: string) => {
    const name = p.slice(root.length);
    const stat = lstatSync(p, { throwIfNoEntry: false });
    if (!stat) { records.push([name, 'missing']); return; }
    if (stat.isDirectory()) { records.push([name, 'directory']); for (const n of readdirSync(p).sort()) visit(join(p, n)); }
    else records.push([name, 'file', createHash('sha256').update(readFileSync(p)).digest('hex')]);
  };
  for (const name of ['HEAD', 'packed-refs', 'refs']) visit(join(root, name));
  const worktrees = join(root, 'worktrees');
  if (existsSync(worktrees)) for (const name of readdirSync(worktrees).sort()) visit(join(worktrees, name, 'HEAD'));
  writeFileSync(snapshotPath(e), JSON.stringify({ digest: createHash('sha256').update(JSON.stringify(records)).digest('hex') }));
}
const savedSnapshot = (e: Env) => JSON.parse(readFileSync(snapshotPath(e), 'utf8')) as { v?: number; digest: string };

test('a snapshot the previous release wrote over a placeholder directory is verified and upgraded, not blocked', async () => {
  const e = makeEnv();
  const ws = e.ctx.ws;
  await ws.ensureWorktree(e.repo, 'UP-A', 'autodev/up-a', 'main');
  mkdirSync(join(common(e), 'worktrees', 'GONE'));
  writeSnapshotAs6259861(e); // recorded "worktrees/GONE/HEAD missing"

  await ws.ensureWorktree(e.repo, 'UP-B', 'autodev/up-b', 'main'); // fetch, prune, add: all on the upgraded snapshot
  assert.equal(savedSnapshot(e).v, 2);
  assert.equal(existsSync(join(common(e), 'worktrees', 'GONE')), false, 'prune removed the placeholder');
  await ws.verifyRefsLocked(e.repo);
  assert.equal((e.ctx.db.prepare("SELECT COUNT(*) n FROM events WHERE type = 'security.worktree_tampered'").get() as { n: number }).n, 0);
});

test('a previous-release snapshot also accepts a placeholder that appeared after it was written (the incident state)', async () => {
  const e = makeEnv();
  const ws = e.ctx.ws;
  const { path: a } = await ws.ensureWorktree(e.repo, 'INC-A', 'autodev/inc-a', 'main');
  writeSnapshotAs6259861(e);
  mkdirSync(join(common(e), 'worktrees', 'INC-GONE'));
  await ws.git(a, ['status']);
  assert.equal(savedSnapshot(e).v, 2);
});

test('a previous-release snapshot with a changed ref stays a tamper error and is not rewritten', async () => {
  const e = makeEnv();
  const ws = e.ctx.ws;
  const { path: a } = await ws.ensureWorktree(e.repo, 'OLD-A', 'autodev/old-a', 'main');
  const head = (await ws.git(a, ['rev-parse', 'HEAD'])).trim();
  mkdirSync(join(common(e), 'worktrees', 'GONE'));
  writeSnapshotAs6259861(e);
  const before = readFileSync(snapshotPath(e), 'utf8');
  writeFileSync(join(common(e), 'refs', 'heads', 'planted'), `${head}\n`);

  await assert.rejects(ws.git(a, ['status']), WorktreeTamperedError);
  await assert.rejects(ws.ensureWorktree(e.repo, 'OLD-B', 'autodev/old-b', 'main'), WorktreeTamperedError);
  assert.equal(readFileSync(snapshotPath(e), 'utf8'), before, 'the legacy snapshot is kept for inspection');
});

test('an unknown snapshot format is refused', async () => {
  const e = makeEnv();
  const ws = e.ctx.ws;
  const { path: a } = await ws.ensureWorktree(e.repo, 'FMT-A', 'autodev/fmt-a', 'main');
  writeFileSync(snapshotPath(e), JSON.stringify({ v: 3, digest: savedSnapshot(e).digest }));
  await assert.rejects(ws.git(a, ['status']), /unknown ref snapshot format/);
});

test('git refusing to remove a worktree keeps the checkout and records, and is reported without undoing the merge', async () => {
  const e = makeEnv({ config: { localCi: 'test -f CHANGES.md' } });
  const t = await e.tracker.createTicket({ projectKey: 'demo', title: 'Locked checkout', description: 'Implement it.', status: 'ready', priority: 2 });
  await e.cycle();
  const j = job(e, t.identifier);
  assert.equal(j.status, 'awaiting_merge', j.error);
  await e.ctx.ws.git(e.ctx.ws.repoDir(e.repo), ['worktree', 'lock', j.worktree]); // `worktree remove --force` now refuses

  await e.scm.merge(e.repo, j.pr_number);
  await e.cycle();
  assert.equal(job(e, t.identifier).status, 'done');
  assert.equal((await e.tracker.getTicket(t.id))!.status, 'done');
  assert.ok(existsSync(join(j.worktree, '.git')), 'checkout kept');
  e.ctx.ws.verifiedRecord(j.worktree); // trusted record kept
  e.ctx.ws.trustedState(j.worktree);
  const event = e.ctx.db.prepare("SELECT message FROM events WHERE type = 'worktree.cleanup_failed'").get() as { message: string } | undefined;
  assert.match(event?.message ?? '', /DEMO-1 .*git worktree remove failed/);
  const list = await e.ctx.ws.git(e.ctx.ws.repoDir(e.repo), ['worktree', 'list', '--porcelain']);
  assert.match(list, /locked/);
});
