import type { FastifyInstance } from 'fastify';
import { audit } from './audit.js';
import { requireActor } from './auth/plugin.js';
import { requireOwner } from './auth/service.js';
import type { Db } from './db/index.js';
import { badRequest } from './domain/errors.js';
import type { Actor } from './domain/types.js';
import { IDEMPOTENCY_RETENTION_MS } from './idempotency.js';
import { STATUS_MIN_GAP_MS, STATUS_TTL_MS } from './status/service.js';

const DAY = 24 * 3600 * 1000;
/** Default acked inbox item retention (days). */
export const ACKED_DELIVERY_RETENTION_MS = 7 * DAY;
/** Default check-in record retention (days); two days covers any UTC day boundary. */
export const CHECKIN_RETENTION_MS = 2 * DAY;
/** Default audit event retention (days). */
export const AUDIT_RETENTION_MS = 90 * DAY;
/** How often a running server prunes. */
export const RETENTION_INTERVAL_MS = 3600 * 1000;

export const RETENTION_BOUNDS = {
  receiptDays: { min: 7, max: 90, default: Math.round(IDEMPOTENCY_RETENTION_MS / DAY) },
  deliveryDays: { min: 1, max: 365, default: Math.round(ACKED_DELIVERY_RETENTION_MS / DAY) },
  checkinDays: { min: 2, max: 90, default: Math.round(CHECKIN_RETENTION_MS / DAY) },
  auditDays: { min: 7, max: 365, default: Math.round(AUDIT_RETENTION_MS / DAY) },
} as const;

export interface RetentionSettings {
  receiptDays: number;
  deliveryDays: number;
  checkinDays: number;
  auditDays: number;
  updatedAt: string | null;
}

export interface RetentionResult {
  receipts: number;
  deliveries: number;
  checkins: number;
  sessions: number;
  pairingCodes: number;
  statuses: number;
  auditEvents: number;
}

interface RetentionRow {
  receipt_days: number;
  delivery_days: number;
  checkin_days: number;
  audit_days: number;
  updated_at: string;
}

export function getRetentionSettings(db: Db, workspaceId: string): RetentionSettings {
  const row = db
    .prepare('SELECT * FROM retention_settings WHERE workspace_id = ?')
    .get(workspaceId) as RetentionRow | undefined;
  if (!row) {
    return {
      receiptDays: RETENTION_BOUNDS.receiptDays.default,
      deliveryDays: RETENTION_BOUNDS.deliveryDays.default,
      checkinDays: RETENTION_BOUNDS.checkinDays.default,
      auditDays: RETENTION_BOUNDS.auditDays.default,
      updatedAt: null,
    };
  }
  return {
    receiptDays: row.receipt_days,
    deliveryDays: row.delivery_days,
    checkinDays: row.checkin_days,
    auditDays: row.audit_days,
    updatedAt: row.updated_at,
  };
}

export function updateRetentionSettings(
  db: Db,
  actor: Actor,
  input: unknown,
  now: Date,
): RetentionSettings {
  requireOwner(actor);
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw badRequest('Send a JSON object with the retention windows to change.');
  }
  const body = input as Record<string, unknown>;
  const allowedKeys = Object.keys(RETENTION_BOUNDS);
  for (const key of Object.keys(body)) {
    if (!allowedKeys.includes(key)) {
      throw badRequest(`Unknown retention setting: ${key}.`);
    }
  }
  const provided = allowedKeys.filter((k) => Object.hasOwn(body, k) && body[k] !== undefined);
  if (provided.length === 0) {
    throw badRequest('Nothing to change.');
  }
  const current = getRetentionSettings(db, actor.workspaceId);
  const pick = (key: keyof typeof RETENTION_BOUNDS): number => {
    if (!Object.hasOwn(body, key) || body[key] === undefined) return current[key];
    const value = body[key];
    const bounds = RETENTION_BOUNDS[key];
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < bounds.min ||
      value > bounds.max
    ) {
      throw badRequest(`${key} must be a whole number from ${bounds.min} to ${bounds.max}.`);
    }
    return value;
  };
  const next = {
    receiptDays: pick('receiptDays'),
    deliveryDays: pick('deliveryDays'),
    checkinDays: pick('checkinDays'),
    auditDays: pick('auditDays'),
  };
  const iso = now.toISOString();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO retention_settings (workspace_id, receipt_days, delivery_days, checkin_days, audit_days, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id) DO UPDATE SET
         receipt_days = excluded.receipt_days,
         delivery_days = excluded.delivery_days,
         checkin_days = excluded.checkin_days,
         audit_days = excluded.audit_days,
         updated_at = excluded.updated_at`,
    ).run(
      actor.workspaceId,
      next.receiptDays,
      next.deliveryDays,
      next.checkinDays,
      next.auditDays,
      iso,
    );
    audit(db, actor.workspaceId, actor.id, 'retention.update', actor.workspaceId, now);
  })();
  return { ...next, updatedAt: iso };
}

/**
 * Removes what has outlived its configured retention window per workspace (or defaults), so nothing
 * grows without bound. Open deliveries and workspace history (messages, tasks, approvals, games)
 * stay untouched.
 */
export function runRetention(db: Db, now: Date): RetentionResult {
  const t = now.getTime();
  const before = (ms: number) => new Date(t - ms).toISOString();
  const iso = now.toISOString();
  return db.transaction(() => {
    const workspaces = db.prepare('SELECT id FROM workspaces').all() as Array<{ id: string }>;
    let receipts = 0;
    let deliveries = 0;
    let checkins = 0;
    let auditEvents = 0;
    const delReceipts = db.prepare(
      `DELETE FROM idempotency_receipts
       WHERE actor_id IN (SELECT id FROM principals WHERE workspace_id = ?) AND created_at <= ?`,
    );
    const delDeliveries = db.prepare(
      `DELETE FROM deliveries
       WHERE recipient_id IN (SELECT id FROM principals WHERE workspace_id = ?)
         AND acked_at IS NOT NULL AND acked_at <= ?`,
    );
    const delCheckins = db.prepare(
      `DELETE FROM checkins
       WHERE principal_id IN (SELECT id FROM principals WHERE workspace_id = ?) AND at <= ?`,
    );
    const delAudit = db.prepare(
      'DELETE FROM audit_events WHERE workspace_id = ? AND created_at <= ?',
    );
    for (const ws of workspaces) {
      const s = getRetentionSettings(db, ws.id);
      receipts += delReceipts.run(ws.id, before(s.receiptDays * DAY)).changes;
      deliveries += delDeliveries.run(ws.id, before(s.deliveryDays * DAY)).changes;
      checkins += delCheckins.run(ws.id, before(s.checkinDays * DAY)).changes;
      auditEvents += delAudit.run(ws.id, before(s.auditDays * DAY)).changes;
    }
    return {
      receipts,
      deliveries,
      checkins,
      sessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(iso).changes,
      pairingCodes: db.prepare('DELETE FROM pairing_codes WHERE expires_at <= ?').run(iso).changes,
      // Expired status lines, and the empty markers left by a clear once their pacing has passed.
      statuses: db
        .prepare("DELETE FROM statuses WHERE set_at <= ? OR (text = '' AND set_at <= ?)")
        .run(before(STATUS_TTL_MS), before(STATUS_MIN_GAP_MS)).changes,
      auditEvents,
    };
  })();
}

/** Owner-only retention settings endpoints. */
export function retentionRoutes(app: FastifyInstance, db: Db, now: () => Date) {
  app.get('/api/retention', async (req) => {
    const actor = requireActor(req);
    requireOwner(actor);
    return {
      retention: getRetentionSettings(db, actor.workspaceId),
      bounds: RETENTION_BOUNDS,
    };
  });

  app.post('/api/retention', async (req) => ({
    retention: updateRetentionSettings(db, requireActor(req), req.body, now()),
    bounds: RETENTION_BOUNDS,
  }));
}
