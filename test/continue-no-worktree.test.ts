import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, job } from './helpers.ts';
import { claimTicket, getJob } from '../src/db.ts';
import { blockJob } from '../src/pipeline.ts';

test('continue: a stop before any worktree exists resumes from the start, not from a missing workspace', async () => {
  const e = makeEnv({ project: { decisionMode: 'continue' } });
  const t = await e.tracker.createTicket({ projectKey: 'demo', title: 'Stopped early', description: 'Implement it.', status: 'ready', priority: 2 });
  await e.tracker.setStatus(t.id, 'in_progress');
  const claimed = claimTicket(e.ctx.db, { ticketId: t.id, identifier: t.identifier, project: 'demo', repo: e.repo }, e.ctx.owner, 60_000)!;
  assert.equal(claimed.worktree, null);

  await blockJob(e.ctx, getJob(e.ctx.db, claimed.id)!, { reason: 'stopped before the workspace stage', question: 'How should this continue?', options: [], recommendation: null, decisionId: null });
  const requeued = getJob(e.ctx.db, claimed.id)!;
  assert.equal(requeued.status, 'queued');
  assert.equal(requeued.stage, 'claimed', 'no worktree yet, so the workspace stage must run again');

  // Resuming creates the worktree instead of running the next stage in a null path.
  await e.cycle();
  const j = job(e, t.identifier);
  assert.equal(j.status, 'awaiting_merge', `${j.error ?? ''}`);
  assert.match(j.worktree, /worktrees\/DEMO-1$/);
});
