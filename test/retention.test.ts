import { beforeEach, describe, expect, it } from 'vitest';
import { runRetention } from '../src/retention.js';
import {
  asAgent,
  asHuman,
  login,
  makeAgent,
  OWNER_PASSWORD,
  setup,
  type TestCtx,
} from './helpers.js';

const DAY = 24 * 3600 * 1000;
let ctx: TestCtx;
let owner: Record<string, string>;
let kira: { id: string; token: string };
let n = 0;

const post = (headers: Record<string, string>, url: string, payload: unknown = {}) =>
  ctx.app.inject({
    method: 'POST',
    url,
    headers: { ...headers, 'idempotency-key': `keep-key-${++n}` },
    payload: payload as Record<string, unknown>,
  });
const count = (table: string) =>
  (ctx.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;

beforeEach(async () => {
  ctx = await setup();
  owner = asHuman(ctx.ownerCookie);
  kira = await makeAgent(ctx, 'kira', 'Kira');
});

describe('retention', () => {
  it('prunes old receipts, acked items and check-ins, and keeps what is still needed', async () => {
    const rooms = (
      await ctx.app.inject({ method: 'GET', url: '/api/rooms', headers: owner })
    ).json().rooms as { id: string; kind: string }[];
    const work = rooms.find((r) => r.kind === 'work')?.id as string;
    await post(owner, `/api/rooms/${work}/messages`, { body: '@kira old note' });
    const first = await ctx.app.inject({
      method: 'GET',
      url: '/api/inbox',
      headers: asAgent(kira.token),
    });
    const ids = (first.json().items as { id: string }[]).map((i) => i.id);
    await post(asAgent(kira.token), '/api/inbox/ack', { ids });

    ctx.clock.advance(8 * DAY);
    owner = asHuman(await login(ctx.app, 'munna', OWNER_PASSWORD)); // sessions last 7 days
    // Fresh activity that must survive: an open delivery, a new receipt, today's check-in.
    await post(owner, `/api/rooms/${work}/messages`, { body: '@kira new note' });
    await ctx.app.inject({ method: 'GET', url: '/api/inbox', headers: asAgent(kira.token) });
    const before = {
      receipts: count('idempotency_receipts'),
      deliveries: count('deliveries'),
      checkins: count('checkins'),
    };

    const r = runRetention(ctx.db, ctx.clock.now());
    expect(r.receipts).toBeGreaterThan(0);
    expect(r.deliveries).toBe(1);
    expect(r.checkins).toBe(1);
    expect(count('idempotency_receipts')).toBe(before.receipts - r.receipts);
    expect(count('deliveries')).toBe(before.deliveries - 1);
    expect(count('checkins')).toBe(1);
    const open = ctx.db
      .prepare('SELECT COUNT(*) AS c FROM deliveries WHERE acked_at IS NULL')
      .get() as { c: number };
    expect(open.c).toBe(1);
    // History stays: both messages are still there.
    expect(count('messages')).toBe(2);
    // Running again right away finds nothing more to do.
    expect(runRetention(ctx.db, ctx.clock.now())).toEqual({
      receipts: 0,
      deliveries: 0,
      checkins: 0,
      sessions: 0,
      pairingCodes: 0,
      statuses: 0,
      auditEvents: 0,
    });
  });

  it('removes expired sessions and pairing codes, which stop working anyway', async () => {
    await post(owner, `/api/agents/${kira.id}/pairing-code`);
    ctx.clock.advance(31 * DAY);
    const r = runRetention(ctx.db, ctx.clock.now());
    expect(r.pairingCodes).toBeGreaterThanOrEqual(1);
    expect(r.sessions).toBeGreaterThanOrEqual(1);
    expect(count('pairing_codes')).toBe(0);
    const me = await ctx.app.inject({ method: 'GET', url: '/api/me', headers: owner });
    expect(me.statusCode).toBe(401);
  });

  it('lets the owner configure retention windows within bounds and applies them per workspace', async () => {
    expect((await ctx.app.inject({ method: 'GET', url: '/api/retention' })).statusCode).toBe(401);
    expect(
      (
        await ctx.app.inject({
          method: 'GET',
          url: '/api/retention',
          headers: asAgent(kira.token),
        })
      ).statusCode,
    ).toBe(403);

    const defaults = (
      await ctx.app.inject({ method: 'GET', url: '/api/retention', headers: owner })
    ).json();
    expect(defaults.retention).toMatchObject({
      receiptDays: 7,
      deliveryDays: 7,
      checkinDays: 2,
      auditDays: 90,
      updatedAt: null,
    });

    // Rejects unauthenticated and non-owner POSTs.
    expect((await post({}, '/api/retention', { auditDays: 30 })).statusCode).toBe(401);
    expect((await post(asAgent(kira.token), '/api/retention', { auditDays: 30 })).statusCode).toBe(
      403,
    );

    // Rejects empty, unknown-key, non-object, out-of-bounds, or non-integer values.
    expect((await post(owner, '/api/retention', {})).statusCode).toBe(400);
    expect((await post(owner, '/api/retention', { audit_days: 30 })).statusCode).toBe(400);
    expect(
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/retention',
          headers: { ...owner, 'content-type': 'application/json' },
          payload: 'null',
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/retention',
          headers: owner,
          payload: [],
        })
      ).statusCode,
    ).toBe(400);
    expect((await post(owner, '/api/retention', { receiptDays: 3 })).statusCode).toBe(400);
    expect((await post(owner, '/api/retention', { auditDays: 1.5 })).statusCode).toBe(400);
    expect((await post(owner, '/api/retention', { deliveryDays: 400 })).statusCode).toBe(400);

    const saved = await post(owner, '/api/retention', {
      receiptDays: 10,
      deliveryDays: 2,
      checkinDays: 3,
      auditDays: 10,
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().retention).toMatchObject({
      receiptDays: 10,
      deliveryDays: 2,
      checkinDays: 3,
      auditDays: 10,
    });
    expect(saved.json().retention.updatedAt).toBeTruthy();

    // Update is recorded in the audit log.
    const auditRow = ctx.db
      .prepare("SELECT COUNT(*) AS c FROM audit_events WHERE action = 'retention.update'")
      .get() as { c: number };
    expect(auditRow.c).toBe(1);

    // Insert a second test workspace with default (longer) audit retention (90d).
    const otherWsId = '01JTESTWSRETENTION00000002';
    ctx.db
      .prepare('INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)')
      .run(otherWsId, 'Other ws', ctx.clock.now().toISOString());
    const oldTs = new Date(ctx.clock.now().getTime() - 11 * DAY).toISOString();
    ctx.db
      .prepare(
        "INSERT INTO audit_events (id, workspace_id, actor_id, action, target, created_at) VALUES ('01JOLDAUDIT000000000000001', ?, NULL, 'old.test', NULL, ?)",
      )
      .run(ctx.workspaceId, oldTs);
    ctx.db
      .prepare(
        "INSERT INTO audit_events (id, workspace_id, actor_id, action, target, created_at) VALUES ('01JOLDAUDIT000000000000002', ?, NULL, 'old.other', NULL, ?)",
      )
      .run(otherWsId, oldTs);
    // Old acked delivery (3d > 2d), kept receipt (8d < 10d), kept checkin (2.5d < 3d).
    const rooms = (
      await ctx.app.inject({ method: 'GET', url: '/api/rooms', headers: owner })
    ).json().rooms as { id: string; kind: string }[];
    const work = rooms.find((r) => r.kind === 'work')?.id as string;
    const msgId = (await post(owner, `/api/rooms/${work}/messages`, { body: 'x' })).json().message
      .id as string;
    ctx.db
      .prepare(
        "INSERT INTO deliveries (id, recipient_id, kind, priority, resource_type, resource_id, created_at, acked_at) VALUES ('01JOLDDELIV000000000000001', ?, 'mention', 4, 'message', ?, ?, ?)",
      )
      .run(kira.id, msgId, oldTs, new Date(ctx.clock.now().getTime() - 3 * DAY).toISOString());
    ctx.db
      .prepare(
        "INSERT INTO idempotency_receipts (actor_id, operation, key, payload_hash, status_code, response_json, created_at) VALUES (?, 'op', 'kept-8d', 'h', 200, '{}', ?)",
      )
      .run(kira.id, new Date(ctx.clock.now().getTime() - 8 * DAY).toISOString());
    ctx.db
      .prepare('INSERT INTO checkins (principal_id, at) VALUES (?, ?)')
      .run(kira.id, new Date(ctx.clock.now().getTime() - 2.5 * DAY).toISOString());

    const pruned = runRetention(ctx.db, ctx.clock.now());
    expect(pruned.auditEvents).toBe(1);
    expect(pruned.deliveries).toBe(1);
    expect(pruned.receipts).toBe(0);
    expect(pruned.checkins).toBe(0);
    const otherAudit = ctx.db
      .prepare('SELECT COUNT(*) AS c FROM audit_events WHERE workspace_id = ?')
      .get(otherWsId) as { c: number };
    expect(otherAudit.c).toBe(1);
    const stillThere = ctx.db
      .prepare("SELECT COUNT(*) AS c FROM audit_events WHERE action = 'retention.update'")
      .get() as { c: number };
    expect(stillThere.c).toBe(1);
  });

  it('round-trips retention settings through backup/restore, rejects invalid rows, and upgrades schema-11 backups', async () => {
    const { exportWorkspace, restoreWorkspace } = await import('../src/backup/service.js');
    const { openDb } = await import('../src/db/index.js');
    await post(owner, '/api/retention', { deliveryDays: 14, auditDays: 180 });
    const snap = exportWorkspace(ctx.db);
    expect(snap.schemaVersion).toBe(15);
    expect(snap.tables.retention_settings).toHaveLength(1);

    const dst = openDb(':memory:');
    restoreWorkspace(dst, snap, 'fresh-owner-password-123');
    const restored = dst
      .prepare('SELECT delivery_days, audit_days FROM retention_settings WHERE workspace_id = ?')
      .get(ctx.workspaceId) as { delivery_days: number; audit_days: number };
    expect(restored).toEqual({ delivery_days: 14, audit_days: 180 });
    dst.close();

    // Rejects duplicate and out-of-bounds retention_settings rows cleanly with 400.
    const dup = structuredClone(snap);
    const firstRow = dup.tables.retention_settings[0];
    if (firstRow) dup.tables.retention_settings.push({ ...firstRow });
    const dstDup = openDb(':memory:');
    expect(() => restoreWorkspace(dstDup, dup, 'fresh-owner-password-123')).toThrow(/at most one/);
    dstDup.close();

    const oob = structuredClone(snap);
    if (oob.tables.retention_settings[0]) {
      oob.tables.retention_settings[0] = {
        ...oob.tables.retention_settings[0],
        receipt_days: 2,
      };
    }
    const dstOob = openDb(':memory:');
    expect(() => restoreWorkspace(dstOob, oob, 'fresh-owner-password-123')).toThrow(/bounds/);
    dstOob.close();

    // Schema-11 backup without retention_settings restores cleanly with defaults.
    const older = structuredClone(snap) as {
      format: string;
      schemaVersion: number;
      tables: Record<string, unknown>;
    };
    older.schemaVersion = 11;
    delete older.tables.retention_settings;
    const dstOld = openDb(':memory:');
    restoreWorkspace(dstOld, older, 'fresh-owner-password-123');
    const oldCount = dstOld.prepare('SELECT COUNT(*) AS c FROM retention_settings').get() as {
      c: number;
    };
    expect(oldCount.c).toBe(0);
    dstOld.close();
  });
});
