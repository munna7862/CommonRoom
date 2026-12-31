import { beforeEach, expect, it } from 'vitest';
import { exportWorkspace, restoreWorkspace } from '../src/backup/service.js';
import { migrate, openDb } from '../src/db/index.js';
import { asAgent, asHuman, makeAgent, setup, type TestCtx } from './helpers.js';

let ctx: TestCtx;
beforeEach(async () => {
  ctx = await setup();
});
let seq = 0;
const post = (
  path: string,
  payload: Record<string, unknown>,
  headers: Record<string, string> = asHuman(ctx.ownerCookie),
) =>
  ctx.app.inject({
    method: 'POST',
    url: '/api/tasks' + path,
    headers: { ...headers, 'idempotency-key': `depends-key-${++seq}` },
    payload,
  });
async function task(title: string): Promise<string> {
  return (await post('', { title, reviewRequired: false })).json().task.id;
}
const set = (id: string, prerequisiteId: string | null, version = 1) =>
  post(`/${id}/prerequisite`, { version, prerequisiteId });
it('blocks claims until completion and allows versioned removal', async () => {
  const a = await task('A'),
    b = await task('B');
  expect((await set(a, b)).statusCode).toBe(200);
  expect((await post(`/${a}/claim`, { version: 2 })).json().error).toBe('waiting');
  expect((await set(a, null, 2)).statusCode).toBe(200);
  expect((await set(a, b, 3)).statusCode).toBe(200);
  await post(`/${b}/claim`, { version: 1 });
  await post(`/${b}/evidence`, { generation: 1, body: 'verified' });
  expect((await post(`/${b}/submit`, { generation: 1 })).json().task.state).toBe('done');
  expect((await post(`/${a}/claim`, { version: 4 })).statusCode).toBe(200);
  expect((await set(a, null, 5)).statusCode).toBe(409);
});
it('serializes competing edits and rejects self links, cycles and overlong chains', async () => {
  const ids: string[] = [];
  for (let i = 0; i < 14; i++) ids.push(await task('Stage ' + i));
  const [a, b, c] = ids as [string, string, string];
  expect((await set(a, a)).statusCode).toBe(400);
  const race = await Promise.all([set(a, b), set(a, c)]);
  expect(race.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  const winner = race[0].statusCode === 200 ? b : c;
  expect((await set(winner, a)).statusCode).toBe(409);
  expect((await set(a, null)).statusCode).toBe(409);
  await set(a, null, 2);
  for (let i = 1; i < 13; i++)
    expect((await set(String(ids[i]), String(ids[i + 1]))).statusCode).toBe(200);
  expect((await set(a, b, 4)).statusCode).toBe(409);
});
it('rejects agent edits and foreign targets and restricts deletion', async () => {
  const a = await task('A'),
    b = await task('B');
  const agent = await makeAgent(ctx, 'pip', 'Pip');
  expect(
    (await post(`/${a}/prerequisite`, { version: 1, prerequisiteId: b }, asAgent(agent.token)))
      .statusCode,
  ).toBe(403);
  ctx.db.prepare("INSERT INTO workspaces(id,name,created_at) VALUES ('other','Other','now')").run();
  ctx.db.prepare("UPDATE tasks SET workspace_id='other' WHERE id=?").run(b);
  expect((await set(a, b)).statusCode).toBe(404);
  ctx.db.prepare('UPDATE tasks SET workspace_id=? WHERE id=?').run(ctx.workspaceId, b);
  await set(a, b);
  ctx.db.prepare('DELETE FROM task_events WHERE task_id=?').run(b);
  expect(() => ctx.db.prepare('DELETE FROM tasks WHERE id=?').run(b)).toThrow();
});
it('migrates v14, round trips edges and rejects malformed graphs atomically', async () => {
  const a = await task('A'),
    b = await task('B');
  await set(a, b);
  const backup = exportWorkspace(ctx.db);
  const db = openDb(':memory:');
  restoreWorkspace(db, backup, 'a-new-owner-password');
  expect(db.prepare('SELECT * FROM task_prerequisites').all()).toEqual(
    backup.tables.task_prerequisites,
  );
  const old = structuredClone(backup);
  old.schemaVersion = 14;
  Reflect.deleteProperty(old.tables, 'task_prerequisites');
  const fresh = openDb(':memory:');
  fresh.exec(
    'DROP TABLE task_prerequisites; DROP INDEX tasks_workspace_id_pair; PRAGMA user_version=14',
  );
  migrate(fresh);
  restoreWorkspace(fresh, old, 'a-new-owner-password');
  expect(fresh.prepare('SELECT * FROM task_prerequisites').all()).toEqual([]);
  for (const target of [a, 'absent']) {
    const bad = structuredClone(backup);
    bad.tables.task_prerequisites.push({
      workspace_id: ctx.workspaceId,
      task_id: b,
      prerequisite_id: target,
    });
    const empty = openDb(':memory:');
    expect(() => restoreWorkspace(empty, bad, 'a-new-owner-password')).toThrow(/Invalid backup/);
    expect(empty.prepare('SELECT * FROM tasks').all()).toEqual([]);
  }
});

it('guards overrides in both directions and lets the owner retire completed links', async () => {
  const a = await task('A'),
    b = await task('B');
  await set(a, b);
  const change = (id: string, state: string) =>
    post(`/${id}/override`, { state, reason: 'owner adjustment' });
  expect((await change(a, 'needs_handoff')).statusCode).toBe(409);
  expect((await change(a, 'done')).statusCode).toBe(409);
  expect((await change(b, 'done')).statusCode).toBe(200);
  expect((await post(`/${a}/claim`, { version: 2 })).statusCode).toBe(200);
  expect((await change(b, 'todo')).statusCode).toBe(409);
  const done = (await change(a, 'done')).json().task;
  const detail = await ctx.app.inject({
    url: '/api/tasks/' + b,
    headers: asHuman(ctx.ownerCookie),
  });
  expect(detail.json().directDependents).toEqual([{ id: a, title: 'A', state: 'done' }]);
  const rejected = await change(b, 'todo');
  expect(rejected.statusCode).toBe(409);
  expect(rejected.json().error).toBe('dependent_started');
  expect((await set(a, null, done.version)).statusCode).toBe(200);
  expect((await change(b, 'todo')).statusCode).toBe(200);
  expect(exportWorkspace(ctx.db).tables.task_prerequisites).toEqual([]);
});

it('shows only current direct dependents to humans in the workspace', async () => {
  const base = await task('Base'),
    next = await task('Next'),
    last = await task('Last'),
    other = await task('Other');
  const read = (id: string, headers: Record<string, string> = asHuman(ctx.ownerCookie)) =>
    ctx.app.inject({ method: 'GET', url: '/api/tasks/' + id, headers });
  const children = async () => (await read(base)).json().directDependents;
  await set(next, base);
  await set(last, next);
  await set(other, base);
  expect(await children()).toEqual([
    { id: next, title: 'Next', state: 'todo' },
    { id: other, title: 'Other', state: 'todo' },
  ]);
  const agent = await makeAgent(ctx, 'reader', 'Reader');
  const response = await read(base, asAgent(agent.token));
  expect(response.statusCode).toBe(200);
  expect(response.json()).not.toHaveProperty('directDependents');
  await set(other, next, 2);
  expect(await children()).toEqual([{ id: next, title: 'Next', state: 'todo' }]);
  await set(next, null, 2);
  expect(await children()).toEqual([]);
  ctx.db.prepare("INSERT INTO workspaces(id,name,created_at) VALUES ('other','Other','now')").run();
  ctx.db.prepare("UPDATE tasks SET workspace_id='other' WHERE id=?").run(base);
  expect((await read(base)).statusCode).toBe(404);
});
