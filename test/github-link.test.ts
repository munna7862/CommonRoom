import { beforeEach, describe, expect, it } from 'vitest';
import { exportWorkspace, restoreWorkspace } from '../src/backup/service.js';
import { openDb } from '../src/db/index.js';
import { asAgent, asHuman, makeAgent, setup, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let owner: Record<string, string>;
let pip: { id: string; token: string };
let moss: { id: string; token: string };

beforeEach(async () => {
  ctx = await setup();
  owner = asHuman(ctx.ownerCookie);
  pip = await makeAgent(ctx, 'pip', 'Pip');
  moss = await makeAgent(ctx, 'moss', 'Moss');
});

let seq = 0;
const call = (headers: Record<string, string>, url: string, payload?: unknown) =>
  ctx.app.inject({
    method: payload === undefined ? 'GET' : 'POST',
    url,
    headers: payload === undefined ? headers : { ...headers, 'idempotency-key': `gh-key-${++seq}` },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

describe('task GitHub links', () => {
  it('accepts valid issue and PR URLs, normalizes trailing slashes, and keeps optional fragments', async () => {
    const issue = (
      await call(owner, '/api/tasks', {
        title: 'Issue link',
        githubUrl: 'https://github.com/org/repo/issues/42/',
      })
    ).json().task;
    expect(issue.githubUrl).toBe('https://github.com/org/repo/issues/42');

    const pr = (
      await call(owner, '/api/tasks', {
        title: 'PR link',
        githubUrl: 'https://github.com/org-1/repo.js/pull/99#issuecomment-123',
      })
    ).json().task;
    expect(pr.githubUrl).toBe('https://github.com/org-1/repo.js/pull/99#issuecomment-123');

    const empty = (await call(owner, '/api/tasks', { title: 'No link', githubUrl: '' })).json()
      .task;
    expect(empty.githubUrl).toBeNull();

    const detail = (await call(asAgent(pip.token), `/api/tasks/${issue.id}`)).json();
    expect(detail.task.githubUrl).toBe('https://github.com/org/repo/issues/42');
    expect(detail.events.find((e: { kind: string }) => e.kind === 'github_url_set')?.body).toBe(
      'https://github.com/org/repo/issues/42',
    );

    const listed = (await call(asAgent(pip.token), '/api/tasks')).json().tasks;
    expect(listed.find((x: { id: string }) => x.id === issue.id).githubUrl).toBe(
      'https://github.com/org/repo/issues/42',
    );
  });

  it('rejects non-GitHub, insecure, parameterized, traversal, hidden-char, oversized, and non-string values', async () => {
    const badValues: unknown[] = [
      'http://github.com/org/repo/issues/1',
      'https://gitlab.com/org/repo/issues/1',
      'https://github.com.evil.test/org/repo/issues/1',
      'https://user:pass@github.com/org/repo/issues/1',
      'https://github.com:8443/org/repo/issues/1',
      'https://github.com/org/repo/issues/1?ref=123',
      'https://github.com/org/repo/tree/main',
      'https://github.com/../repo/issues/1',
      'https://github.com/org/../issues/1',
      'https://github.com/org/repo/issues/abc',
      'https://github.com/org/repo/issues/0',
      '   ',
      'javascript:alert(1)',
      'https://github.com/org/repo/issues/1\u200b',
      `https://github.com/org/repo/issues/1#${'a'.repeat(300)}`,
      12345,
      { href: 'https://github.com/org/repo/issues/1' },
    ];
    for (const bad of badValues) {
      const res = await call(owner, '/api/tasks', { title: 'Bad link', githubUrl: bad });
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json().error, JSON.stringify(bad)).toBe('bad_github_url');
    }
  });

  it('allows owner or creator to update or clear with CAS, refuses others and done tasks', async () => {
    const byPip = (await call(asAgent(pip.token), '/api/tasks', { title: 'Pip task' })).json().task;
    const set = (
      await call(asAgent(pip.token), `/api/tasks/${byPip.id}/github-url`, {
        githubUrl: 'https://github.com/org/repo/issues/7',
        version: byPip.version,
      })
    ).json().task;
    expect(set.githubUrl).toBe('https://github.com/org/repo/issues/7');

    // Setting the same normalized URL is a no-op.
    const same = (
      await call(owner, `/api/tasks/${byPip.id}/github-url`, {
        githubUrl: 'https://github.com/org/repo/issues/7/',
        version: set.version,
      })
    ).json().task;
    expect(same.version).toBe(set.version);

    const omitted = await call(owner, `/api/tasks/${byPip.id}/github-url`, {
      version: set.version,
    });
    expect(omitted.statusCode).toBe(400);
    expect(omitted.json().error).toBe('bad_github_url');

    const denied = await call(asAgent(moss.token), `/api/tasks/${byPip.id}/github-url`, {
      githubUrl: 'https://github.com/org/repo/issues/8',
      version: set.version,
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toBe('not_allowed');

    const stale = await call(owner, `/api/tasks/${byPip.id}/github-url`, {
      githubUrl: 'https://github.com/org/repo/issues/8',
      version: byPip.version,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toBe('stale_version');

    const cleared = (
      await call(owner, `/api/tasks/${byPip.id}/github-url`, {
        githubUrl: null,
        version: set.version,
      })
    ).json().task;
    expect(cleared.githubUrl).toBeNull();

    const kinds = (await call(owner, `/api/tasks/${byPip.id}`))
      .json()
      .events.map((e: { kind: string }) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(['github_url_set', 'github_url_cleared']));

    const quick = (
      await call(owner, '/api/tasks', {
        title: 'Quick',
        reviewRequired: false,
        githubUrl: 'https://github.com/org/repo/pull/1',
      })
    ).json().task;
    const c = (
      await call(asAgent(moss.token), `/api/tasks/${quick.id}/claim`, { version: quick.version })
    ).json().task;
    await call(asAgent(moss.token), `/api/tasks/${quick.id}/evidence`, {
      generation: c.claimGeneration,
      body: 'Done',
    });
    const done = (
      await call(asAgent(moss.token), `/api/tasks/${quick.id}/submit`, {
        generation: c.claimGeneration,
      })
    ).json().task;
    const late = await call(owner, `/api/tasks/${quick.id}/github-url`, {
      githubUrl: 'https://github.com/org/repo/pull/2',
      version: done.version,
    });
    expect(late.statusCode).toBe(409);
    expect(late.json().error).toBe('bad_state');
  });

  it('clears github_url when erasing the task creator', async () => {
    const t = (
      await call(asAgent(pip.token), '/api/tasks', {
        title: 'Pip secret task',
        githubUrl: 'https://github.com/org/private/issues/5',
      })
    ).json().task;
    const erased = await call(owner, `/api/members/${pip.id}/erase`, { confirmHandle: 'pip' });
    expect(erased.statusCode).toBe(200);
    const row = ctx.db.prepare('SELECT github_url FROM tasks WHERE id = ?').get(t.id) as {
      github_url: string | null;
    };
    expect(row.github_url).toBeNull();
    const ev = ctx.db
      .prepare("SELECT body FROM task_events WHERE task_id = ? AND kind = 'github_url_set'")
      .get(t.id) as { body: string };
    expect(ev.body).not.toContain('github.com');
  });

  it('round-trips through backup/restore, rejects invalid and non-canonical URLs, and upgrades schema-12 backups', async () => {
    const t = (
      await call(owner, '/api/tasks', {
        title: 'Backed up',
        githubUrl: 'https://github.com/org/repo/pull/12',
      })
    ).json().task;
    const backup = exportWorkspace(ctx.db);
    expect(backup.schemaVersion).toBe(13);

    const fresh = openDb(':memory:');
    restoreWorkspace(fresh, backup, 'a-new-owner-password');
    expect(
      (
        fresh.prepare('SELECT github_url FROM tasks WHERE id = ?').get(t.id) as {
          github_url: string;
        }
      ).github_url,
    ).toBe('https://github.com/org/repo/pull/12');

    const bad = structuredClone(backup) as unknown as {
      tables: { tasks: Record<string, unknown>[] };
    };
    if (bad.tables.tasks[0]) {
      bad.tables.tasks[0].github_url = 'https://evil.example/org/repo/pull/12';
    }
    expect(() => restoreWorkspace(openDb(':memory:'), bad, 'a-new-owner-password')).toThrow();

    const nonCanonical = structuredClone(backup) as unknown as {
      tables: { tasks: Record<string, unknown>[] };
    };
    if (nonCanonical.tables.tasks[0]) {
      nonCanonical.tables.tasks[0].github_url = 'https://github.com/org/repo/pull/12/';
    }
    expect(() =>
      restoreWorkspace(openDb(':memory:'), nonCanonical, 'a-new-owner-password'),
    ).toThrow();

    const old = structuredClone(backup) as unknown as {
      schemaVersion: number;
      tables: { tasks: Record<string, unknown>[] };
    };
    old.schemaVersion = 12;
    for (const row of old.tables.tasks) delete row.github_url;
    const upgraded = openDb(':memory:');
    restoreWorkspace(upgraded, old, 'a-new-owner-password');
    expect(
      (
        upgraded.prepare('SELECT github_url FROM tasks WHERE id = ?').get(t.id) as {
          github_url: null;
        }
      ).github_url,
    ).toBeNull();
  });
});
