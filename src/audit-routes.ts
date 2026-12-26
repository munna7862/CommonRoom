import type { FastifyInstance } from 'fastify';
import { requireActor } from './auth/plugin.js';
import { requireOwner } from './auth/service.js';
import type { Db } from './db/index.js';
import { badRequest } from './domain/errors.js';
import type { Actor } from './domain/types.js';

interface AuditRow {
  id: string;
  actor_id: string | null;
  action: string;
  target: string | null;
  created_at: string;
}

export interface AuditEventView {
  id: string;
  actorId: string | null;
  action: string;
  target: string | null;
  createdAt: string;
}

export function listAuditEvents(
  db: Db,
  actor: Actor,
  opts: { action?: unknown; actorId?: unknown; before?: unknown; limit?: unknown } = {},
): { events: AuditEventView[]; nextCursor: string | null; actions: string[] } {
  requireOwner(actor);

  let limit = 50;
  if (opts.limit !== undefined && opts.limit !== '') {
    if (typeof opts.limit === 'string' && !/^\d+$/.test(opts.limit)) {
      throw badRequest('limit must be a whole number from 1 to 100.');
    }
    const n = typeof opts.limit === 'number' ? opts.limit : Number(opts.limit);
    if (!Number.isInteger(n) || n < 1 || n > 100) {
      throw badRequest('limit must be a whole number from 1 to 100.');
    }
    limit = n;
  }

  const where = ['workspace_id = ?'];
  const params: unknown[] = [actor.workspaceId];

  if (opts.action !== undefined && opts.action !== '') {
    if (typeof opts.action !== 'string' || opts.action.length > 60) {
      throw badRequest('action must be a short string.');
    }
    where.push('action = ?');
    params.push(opts.action);
  }
  if (opts.actorId !== undefined && opts.actorId !== '') {
    if (typeof opts.actorId !== 'string' || opts.actorId.length > 64) {
      throw badRequest('actorId must be a valid member id.');
    }
    where.push('actor_id = ?');
    params.push(opts.actorId);
  }
  if (opts.before !== undefined && opts.before !== '') {
    if (typeof opts.before !== 'string' || opts.before.length > 64) {
      throw badRequest('before must be a valid event id.');
    }
    where.push('id < ?');
    params.push(opts.before);
  }

  const rows = db
    .prepare(
      `SELECT id, actor_id, action, target, created_at
       FROM audit_events
       WHERE ${where.join(' AND ')}
       ORDER BY id DESC
       LIMIT ?`,
    )
    .all(...params, limit + 1) as AuditRow[];

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const actions = (
    db
      .prepare('SELECT DISTINCT action FROM audit_events WHERE workspace_id = ? ORDER BY action')
      .all(actor.workspaceId) as Array<{ action: string }>
  ).map((r) => r.action);

  return {
    events: page.map((r) => ({
      id: r.id,
      actorId: r.actor_id,
      action: r.action,
      target: r.target,
      createdAt: r.created_at,
    })),
    nextCursor: hasMore ? (page.at(-1)?.id ?? null) : null,
    actions,
  };
}

/** Owner-only, read-only audit trail for the caller's workspace. */
export function auditRoutes(app: FastifyInstance, db: Db) {
  app.get<{
    Querystring: { action?: string; actorId?: string; before?: string; limit?: string };
  }>('/api/audit', async (req) =>
    listAuditEvents(db, requireActor(req), {
      action: req.query.action,
      actorId: req.query.actorId,
      before: req.query.before,
      limit: req.query.limit,
    }),
  );
}
