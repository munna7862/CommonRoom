import { describe, expect, it } from 'vitest';
import { audit } from '../src/audit.js';
import { asAgent, asHuman, login, makeAgent, OWNER_PASSWORD, setup } from './helpers.js';

describe('audit log API', () => {
  it('is owner only', async () => {
    const ctx = await setup();
    const agent = await makeAgent(ctx, 'pip', 'Pip');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/members',
      headers: asHuman(ctx.ownerCookie),
      payload: { handle: 'sam', displayName: 'Sam', password: OWNER_PASSWORD },
    });
    const memberCookie = await login(ctx.app, 'sam', OWNER_PASSWORD);

    expect((await ctx.app.inject({ method: 'GET', url: '/api/audit' })).statusCode).toBe(401);
    expect(
      (await ctx.app.inject({ method: 'GET', url: '/api/audit', headers: asAgent(agent.token) }))
        .statusCode,
    ).toBe(403);
    expect(
      (await ctx.app.inject({ method: 'GET', url: '/api/audit', headers: asHuman(memberCookie) }))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await ctx.app.inject({
          method: 'GET',
          url: '/api/audit',
          headers: asHuman(ctx.ownerCookie),
        })
      ).statusCode,
    ).toBe(200);
  });

  it('scopes events to the caller workspace, filters, validates limit, and paginates newest first', async () => {
    const ctx = await setup();
    const agent = await makeAgent(ctx, 'pip', 'Pip');
    const otherWsId = '01JTESTWORKSPACE0000000002';
    const otherOwnerId = '01JTESTOTHEROWNER000000002';
    ctx.db
      .prepare('INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)')
      .run(otherWsId, 'Other crew', new Date().toISOString());
    ctx.db
      .prepare(
        "INSERT INTO principals (id, workspace_id, kind, handle, display_name, role, status, created_at) VALUES (?, ?, 'human', 'other-owner', 'Other', 'owner', 'active', ?)",
      )
      .run(otherOwnerId, otherWsId, new Date().toISOString());
    audit(ctx.db, otherWsId, otherOwnerId, 'secret.action', 'other-target', new Date());

    const all = (
      await ctx.app.inject({
        method: 'GET',
        url: '/api/audit',
        headers: asHuman(ctx.ownerCookie),
      })
    ).json();
    expect(all.events.length).toBeGreaterThanOrEqual(4);
    expect(all.events.some((e: { action: string }) => e.action === 'secret.action')).toBe(false);
    expect(all.actions).toContain('workspace.init');
    expect(all.actions).toContain('agent.paired');
    expect(all.actions).not.toContain('secret.action');

    const ids = all.events.map((e: { id: string }) => e.id);
    expect(ids).toEqual([...ids].sort().reverse());

    const byAction = (
      await ctx.app.inject({
        method: 'GET',
        url: '/api/audit?action=agent.paired',
        headers: asHuman(ctx.ownerCookie),
      })
    ).json();
    expect(byAction.events.length).toBe(1);
    expect(byAction.events[0].actorId).toBe(agent.id);

    const byActor = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/audit?actorId=${encodeURIComponent(agent.id)}`,
        headers: asHuman(ctx.ownerCookie),
      })
    ).json();
    expect(byActor.events.length).toBe(1);
    expect(byActor.events[0].action).toBe('agent.paired');

    const p1 = (
      await ctx.app.inject({
        method: 'GET',
        url: '/api/audit?limit=2',
        headers: asHuman(ctx.ownerCookie),
      })
    ).json();
    expect(p1.events).toHaveLength(2);
    expect(p1.nextCursor).toBe(p1.events[1].id);
    const p2 = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/audit?limit=2&before=${encodeURIComponent(p1.nextCursor)}`,
        headers: asHuman(ctx.ownerCookie),
      })
    ).json();
    expect(p2.events.length).toBeGreaterThanOrEqual(1);
    const p1Ids = new Set(p1.events.map((e: { id: string }) => e.id));
    for (const e of p2.events) expect(p1Ids.has(e.id)).toBe(false);

    expect(
      (
        await ctx.app.inject({
          method: 'GET',
          url: '/api/audit?limit=0',
          headers: asHuman(ctx.ownerCookie),
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await ctx.app.inject({
          method: 'GET',
          url: '/api/audit?limit=101',
          headers: asHuman(ctx.ownerCookie),
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await ctx.app.inject({
          method: 'GET',
          url: '/api/audit?limit=abc',
          headers: asHuman(ctx.ownerCookie),
        })
      ).statusCode,
    ).toBe(400);
    for (const bad of ['10.0', '1e1', '-1', '1.5', '0x10']) {
      expect(
        (
          await ctx.app.inject({
            method: 'GET',
            url: `/api/audit?limit=${encodeURIComponent(bad)}`,
            headers: asHuman(ctx.ownerCookie),
          })
        ).statusCode,
      ).toBe(400);
    }

    const crossActor = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/audit?actorId=${encodeURIComponent(otherOwnerId)}`,
        headers: asHuman(ctx.ownerCookie),
      })
    ).json();
    expect(crossActor.events).toEqual([]);

    audit(ctx.db, ctx.workspaceId, null, 'system.check', null, new Date());
    const sys = (
      await ctx.app.inject({
        method: 'GET',
        url: '/api/audit?action=system.check',
        headers: asHuman(ctx.ownerCookie),
      })
    ).json();
    expect(sys.events).toHaveLength(1);
    expect(sys.events[0].actorId).toBeNull();
    expect(sys.nextCursor).toBeNull();

    const exact = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/audit?limit=${all.events.length + 1}`,
        headers: asHuman(ctx.ownerCookie),
      })
    ).json();
    expect(exact.events).toHaveLength(all.events.length + 1);
    expect(exact.nextCursor).toBeNull();
  });
});
