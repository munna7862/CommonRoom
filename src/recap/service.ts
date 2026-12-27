import type { FastifyInstance } from 'fastify';
import { requireActor } from '../auth/plugin.js';
import type { Db } from '../db/index.js';
import { badRequest } from '../domain/errors.js';
import type { Actor } from '../domain/types.js';

/** How many days back the recap can look, today included. */
export const RECAP_DAYS = 7;
const FINISHED_SHOWN = 10;
const WEEKLY_FINISHED_SHOWN = 15;

export interface Recap {
  day: string;
  tasks: {
    finished: number;
    sentBack: number;
    blocked: number;
    handedOff: number;
    /** Who did the work as of that finish, not whoever holds the task now. */
    finishedList: { id: string; title: string; finishedBy: string | null }[];
  };
  /** Only for members of the café room. */
  cafe: { posts: number; people: number } | null;
  /** Only for members of the game room. */
  game: { theme: string; state: 'open' | 'won' | 'closed'; words: number; players: number } | null;
}

export interface WeeklyRecap {
  startDay: string;
  endDay: string;
  tasks: Recap['tasks'];
  cafe: Recap['cafe'];
  games: { rounds: number; won: number; words: number; players: number } | null;
}

/**
 * A count-only summary of one UTC day (or the last 7 UTC days): no AI text, no new tracking.
 * Task numbers come from task history; café and game numbers only for someone who is in those rooms.
 */
export class RecapService {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date,
  ) {}

  day(actor: Actor, dayInput?: unknown): Recap {
    const today = this.now().toISOString().slice(0, 10);
    const day = dayInput === undefined || dayInput === '' ? today : dayInput;
    // A real UTC calendar day only: 2026-02-30 would otherwise roll over into March.
    if (
      typeof day !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      Number.isNaN(Date.parse(`${day}T00:00:00.000Z`)) ||
      new Date(`${day}T00:00:00.000Z`).toISOString().slice(0, 10) !== day
    )
      throw badRequest('day must be a real date like 2026-12-19.');
    const earliest = new Date(Date.parse(today) - (RECAP_DAYS - 1) * 864e5)
      .toISOString()
      .slice(0, 10);
    if (day > today || day < earliest)
      throw badRequest(`The recap covers the last ${RECAP_DAYS} days (UTC).`, 'out_of_range');
    const from = `${day}T00:00:00.000Z`;
    const to = new Date(Date.parse(from) + 864e5).toISOString();

    return {
      day,
      tasks: this.tasksSummary(actor.workspaceId, from, to, FINISHED_SHOWN),
      cafe: this.cafe(actor, from, to),
      game: this.game(actor, day),
    };
  }

  /** Rolling 7-day UTC summary ending today, for "what we built" highlights. */
  week(actor: Actor): WeeklyRecap {
    const endDay = this.now().toISOString().slice(0, 10);
    const startDay = new Date(Date.parse(`${endDay}T00:00:00.000Z`) - (RECAP_DAYS - 1) * 864e5)
      .toISOString()
      .slice(0, 10);
    const from = `${startDay}T00:00:00.000Z`;
    const to = new Date(Date.parse(`${endDay}T00:00:00.000Z`) + 864e5).toISOString();

    return {
      startDay,
      endDay,
      tasks: this.tasksSummary(actor.workspaceId, from, to, WEEKLY_FINISHED_SHOWN),
      cafe: this.cafe(actor, from, to),
      games: this.gamesRange(actor, startDay, endDay),
    };
  }

  private tasksSummary(ws: string, from: string, to: string, limit: number): Recap['tasks'] {
    const counts = this.db
      .prepare(
        `SELECT e.kind, COUNT(*) AS n FROM task_events e JOIN tasks t ON t.id = e.task_id
         WHERE t.workspace_id = ? AND e.created_at >= ? AND e.created_at < ?
           AND e.kind IN ('done', 'approved', 'returned', 'blocked', 'released', 'lease_expired')
         GROUP BY e.kind`,
      )
      .all(ws, from, to) as { kind: string; n: number }[];
    const n = (...kinds: string[]) =>
      counts.filter((c) => kinds.includes(c.kind)).reduce((a, c) => a + c.n, 0);
    const finishedList = this.db
      .prepare(
        // 'done' is written by the worker; for 'approved', the worker is whoever submitted the
        // version that was approved (the latest submit before that approval).
        `SELECT t.id, t.title,
           CASE WHEN e.kind = 'done' THEN e.actor_id ELSE (
             SELECT s.actor_id FROM task_events s
             WHERE s.task_id = e.task_id AND s.kind = 'submitted' AND s.id < e.id
             ORDER BY s.id DESC LIMIT 1
           ) END AS finished_by
         FROM task_events e JOIN tasks t ON t.id = e.task_id
         WHERE t.workspace_id = ? AND e.created_at >= ? AND e.created_at < ?
           AND e.kind IN ('done', 'approved')
         ORDER BY e.created_at DESC, e.id DESC LIMIT ?`,
      )
      .all(ws, from, to, limit) as {
      id: string;
      title: string;
      finished_by: string | null;
    }[];

    return {
      finished: n('done', 'approved'),
      sentBack: n('returned'),
      blocked: n('blocked'),
      handedOff: n('released', 'lease_expired'),
      finishedList: finishedList.map((r) => ({
        id: r.id,
        title: r.title,
        finishedBy: r.finished_by,
      })),
    };
  }

  private memberRoom(actor: Actor, kind: 'cafe' | 'game'): string | undefined {
    const row = this.db
      .prepare(
        `SELECT r.id FROM rooms r JOIN room_members m ON m.room_id = r.id AND m.principal_id = ?
         WHERE r.workspace_id = ? AND r.kind = ? ORDER BY r.created_at LIMIT 1`,
      )
      .get(actor.id, actor.workspaceId, kind) as { id: string } | undefined;
    return row?.id;
  }

  private cafe(actor: Actor, from: string, to: string): Recap['cafe'] {
    const room = this.memberRoom(actor, 'cafe');
    if (!room) return null;
    const row = this.db
      .prepare(
        'SELECT COUNT(*) AS posts, COUNT(DISTINCT author_id) AS people FROM messages WHERE room_id = ? AND created_at >= ? AND created_at < ? AND deleted_at IS NULL',
      )
      .get(room, from, to) as { posts: number; people: number };
    return { posts: row.posts, people: row.people };
  }

  private game(actor: Actor, day: string): Recap['game'] {
    const room = this.memberRoom(actor, 'game');
    if (!room) return null;
    const g = this.db
      .prepare('SELECT id, theme, state FROM games WHERE room_id = ? AND day = ?')
      .get(room, day) as
      | { id: string; theme: string; state: 'open' | 'won' | 'closed' }
      | undefined;
    if (!g) return null;
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS words, COUNT(DISTINCT principal_id) AS players FROM game_turns WHERE game_id = ? AND kind = 'word'",
      )
      .get(g.id) as { words: number; players: number };
    return { theme: g.theme, state: g.state, words: row.words, players: row.players };
  }

  private gamesRange(actor: Actor, startDay: string, endDay: string): WeeklyRecap['games'] {
    const room = this.memberRoom(actor, 'game');
    if (!room) return null;
    const summary = this.db
      .prepare(
        `SELECT COUNT(*) AS rounds, SUM(CASE WHEN state = 'won' THEN 1 ELSE 0 END) AS won
         FROM games WHERE room_id = ? AND day >= ? AND day <= ?`,
      )
      .get(room, startDay, endDay) as { rounds: number; won: number | null };
    const turns = this.db
      .prepare(
        `SELECT COUNT(*) AS words, COUNT(DISTINCT gt.principal_id) AS players
         FROM game_turns gt JOIN games g ON g.id = gt.game_id
         WHERE g.room_id = ? AND g.day >= ? AND g.day <= ? AND gt.kind = 'word'`,
      )
      .get(room, startDay, endDay) as { words: number; players: number };
    return {
      rounds: summary.rounds,
      won: summary.won ?? 0,
      words: turns.words,
      players: turns.players,
    };
  }
}

export function recapRoutes(app: FastifyInstance, recap: RecapService) {
  app.get<{ Querystring: { day?: string } }>('/api/recap', async (req) => ({
    recap: recap.day(requireActor(req), req.query.day),
  }));
  app.get('/api/recap/weekly', async (req) => ({
    weekly: recap.week(requireActor(req)),
  }));
}
