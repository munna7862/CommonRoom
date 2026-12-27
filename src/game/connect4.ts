import type { FastifyInstance } from 'fastify';
import { requireActor } from '../auth/plugin.js';
import type { Db } from '../db/index.js';
import { badRequest, conflict, forbidden, notFound } from '../domain/errors.js';
import { newId } from '../domain/ids.js';
import type { Actor } from '../domain/types.js';
import { idempotent } from '../idempotency.js';
import type { RoomService } from '../rooms/service.js';

export const C4_COLS = 7;
export const C4_ROWS = 6;
export const C4_MAX_LIST = 30;

export type C4Mark = 'X' | 'O';
export type C4State = 'open' | 'won' | 'draw' | 'closed';
export type C4Board = Array<Array<C4Mark | null>>;

interface C4GameRow {
  id: string;
  room_id: string;
  player_x_id: string;
  player_o_id: string;
  state: C4State;
  winner_id: string | null;
  next_player_id: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

interface C4MoveRow {
  id: string;
  game_id: string;
  principal_id: string;
  col: number;
  seq: number;
  created_at: string;
}

export function emptyBoard(): C4Board {
  return Array.from({ length: C4_ROWS }, () => Array<C4Mark | null>(C4_COLS).fill(null));
}

/** Drops a disc into the lowest empty slot of `col`. Returns row index, or -1 if full. */
export function dropDisc(board: C4Board, col: number, mark: C4Mark): number {
  for (let r = C4_ROWS - 1; r >= 0; r--) {
    const row = board[r];
    if (row && row[col] === null) {
      row[col] = mark;
      return r;
    }
  }
  return -1;
}

/** Checks horizontal, vertical, and both diagonal lines of four for `mark`. */
export function hasWinner(board: C4Board, mark: C4Mark): boolean {
  const dirs = [
    [0, 1],
    [1, 0],
    [1, 1],
    [1, -1],
  ] as const;
  for (let r = 0; r < C4_ROWS; r++) {
    for (let c = 0; c < C4_COLS; c++) {
      if (board[r]?.[c] !== mark) continue;
      for (const [dr, dc] of dirs) {
        let count = 1;
        for (let k = 1; k < 4; k++) {
          if (board[r + dr * k]?.[c + dc * k] === mark) count++;
          else break;
        }
        if (count === 4) return true;
      }
    }
  }
  return false;
}

export function buildBoard(moves: Array<{ col: number; mark: C4Mark }>): C4Board {
  const board = emptyBoard();
  for (const m of moves) dropDisc(board, m.col, m.mark);
  return board;
}

/**
 * Async two-player Connect Four played in the workspace's games room.
 * Moves are transactional, ordered by `seq`, and idempotent via `Idempotency-Key`.
 */
export class Connect4Service {
  constructor(
    private readonly db: Db,
    private readonly rooms: RoomService,
    private readonly now: () => Date,
  ) {}

  private gamesRoom(actor: Actor): string {
    const row = this.db
      .prepare(
        "SELECT id FROM rooms WHERE workspace_id = ? AND kind = 'game' ORDER BY created_at LIMIT 1",
      )
      .get(actor.workspaceId) as { id: string } | undefined;
    if (!row) throw notFound('This workspace has no games room.');
    return row.id;
  }

  private roomPlayers(roomId: string): string[] {
    return (
      this.db
        .prepare(
          `SELECT p.id FROM room_members m JOIN principals p ON p.id = m.principal_id
           WHERE m.room_id = ? AND p.status = 'active' ORDER BY p.id`,
        )
        .all(roomId) as Array<{ id: string }>
    ).map((r) => r.id);
  }

  private gameFor(actor: Actor, gameId: string): C4GameRow {
    const game = this.db
      .prepare(
        `SELECT g.* FROM c4_games g JOIN rooms r ON r.id = g.room_id
         WHERE g.id = ? AND r.workspace_id = ?`,
      )
      .get(gameId, actor.workspaceId) as C4GameRow | undefined;
    if (!game) throw notFound('Game not found.');
    this.rooms.requireMember(actor, game.room_id);
    return game;
  }

  private movesFor(gameId: string): C4MoveRow[] {
    return this.db
      .prepare('SELECT * FROM c4_moves WHERE game_id = ? ORDER BY seq')
      .all(gameId) as C4MoveRow[];
  }

  private view(game: C4GameRow) {
    const moves = this.movesFor(game.id);
    const board = buildBoard(
      moves.map((m) => ({
        col: m.col,
        mark: m.principal_id === game.player_x_id ? 'X' : 'O',
      })),
    );
    const last = moves.at(-1);
    return {
      id: game.id,
      roomId: game.room_id,
      playerXId: game.player_x_id,
      playerOId: game.player_o_id,
      state: game.state,
      winnerId: game.winner_id,
      nextPlayerId: game.next_player_id,
      version: game.version,
      nextSeq: (last?.seq ?? 0) + 1,
      moveCount: moves.length,
      board,
      moves: moves.map((m) => ({
        seq: m.seq,
        principalId: m.principal_id,
        col: m.col,
        mark: m.principal_id === game.player_x_id ? ('X' as const) : ('O' as const),
        createdAt: m.created_at,
      })),
      createdAt: game.created_at,
      updatedAt: game.updated_at,
    };
  }

  requireAccess(actor: Actor, gameId: string): void {
    this.gameFor(actor, gameId);
  }

  requireGamesRoomAccess(actor: Actor): void {
    this.rooms.requireMember(actor, this.gamesRoom(actor));
  }

  list(actor: Actor) {
    const roomId = this.gamesRoom(actor);
    this.rooms.requireMember(actor, roomId);
    const rows = this.db
      .prepare('SELECT * FROM c4_games WHERE room_id = ? ORDER BY updated_at DESC, id DESC LIMIT ?')
      .all(roomId, C4_MAX_LIST) as C4GameRow[];
    return {
      games: rows.map((g) => this.view(g)),
      members: this.roomPlayers(roomId),
    };
  }

  get(actor: Actor, gameId: string) {
    return this.view(this.gameFor(actor, gameId));
  }

  create(actor: Actor, input: { opponentId: unknown }) {
    const roomId = this.gamesRoom(actor);
    this.rooms.requireMember(actor, roomId);
    if (typeof input.opponentId !== 'string' || !input.opponentId) {
      throw badRequest('opponentId is required.', 'bad_opponent');
    }
    if (input.opponentId === actor.id) {
      throw badRequest('Pick someone else to play against.', 'bad_opponent');
    }
    const opponent = this.db
      .prepare(
        `SELECT p.id FROM principals p JOIN room_members m ON m.principal_id = p.id
         WHERE p.id = ? AND p.workspace_id = ? AND p.status = 'active' AND m.room_id = ?`,
      )
      .get(input.opponentId, actor.workspaceId, roomId) as { id: string } | undefined;
    if (!opponent) {
      throw badRequest('Pick an active member of the games room.', 'bad_opponent');
    }
    const id = newId();
    const iso = this.now().toISOString();
    this.db
      .prepare(
        `INSERT INTO c4_games (id, room_id, player_x_id, player_o_id, state, winner_id, next_player_id, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'open', NULL, ?, 1, ?, ?)`,
      )
      .run(id, roomId, actor.id, opponent.id, actor.id, iso, iso);
    return this.view(this.gameFor(actor, id));
  }

  move(actor: Actor, gameId: string, input: { col: unknown; expectedSeq: unknown }) {
    return this.db.transaction(() => {
      const game = this.gameFor(actor, gameId);
      if (game.state !== 'open') {
        throw conflict('This game is already over.', 'game_closed');
      }
      if (actor.id !== game.player_x_id && actor.id !== game.player_o_id) {
        throw forbidden('Only players in this game can drop a disc.', 'not_player');
      }
      const moves = this.movesFor(game.id);
      const nextSeq = (moves.at(-1)?.seq ?? 0) + 1;
      if (
        typeof input.expectedSeq !== 'number' ||
        !Number.isInteger(input.expectedSeq) ||
        input.expectedSeq !== nextSeq
      ) {
        throw conflict('The board changed since you looked. Reload and try again.', 'stale_turn');
      }
      if (game.next_player_id !== actor.id) {
        throw forbidden('It is not your turn yet.', 'not_your_turn');
      }
      if (
        typeof input.col !== 'number' ||
        !Number.isInteger(input.col) ||
        input.col < 0 ||
        input.col >= C4_COLS
      ) {
        throw badRequest(`col must be an integer from 0 to ${C4_COLS - 1}.`, 'bad_column');
      }
      const board = buildBoard(
        moves.map((m) => ({
          col: m.col,
          mark: m.principal_id === game.player_x_id ? 'X' : 'O',
        })),
      );
      const mark: C4Mark = actor.id === game.player_x_id ? 'X' : 'O';
      if (dropDisc(board, input.col, mark) === -1) {
        throw conflict('That column is full.', 'column_full');
      }
      const iso = this.now().toISOString();
      this.db
        .prepare(
          'INSERT INTO c4_moves (id, game_id, principal_id, col, seq, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(newId(), game.id, actor.id, input.col, nextSeq, iso);

      let state: C4State = 'open';
      let winnerId: string | null = null;
      let nextPlayerId: string | null =
        actor.id === game.player_x_id ? game.player_o_id : game.player_x_id;
      if (hasWinner(board, mark)) {
        state = 'won';
        winnerId = actor.id;
        nextPlayerId = null;
      } else if (moves.length + 1 >= C4_ROWS * C4_COLS) {
        state = 'draw';
        winnerId = null;
        nextPlayerId = null;
      }
      const res = this.db
        .prepare(
          `UPDATE c4_games SET state = ?, winner_id = ?, next_player_id = ?, version = version + 1, updated_at = ?
           WHERE id = ? AND version = ?`,
        )
        .run(state, winnerId, nextPlayerId, iso, game.id, game.version);
      if (res.changes !== 1) {
        throw conflict('The board changed since you looked. Reload and try again.', 'stale_turn');
      }
      return this.view(this.gameFor(actor, game.id));
    })();
  }

  forfeit(actor: Actor, gameId: string) {
    return this.db.transaction(() => {
      const game = this.gameFor(actor, gameId);
      if (game.state !== 'open') {
        throw conflict('This game is already over.', 'game_closed');
      }
      if (actor.id !== game.player_x_id && actor.id !== game.player_o_id) {
        throw forbidden('Only players in this game can forfeit.', 'not_player');
      }
      const winnerId = actor.id === game.player_x_id ? game.player_o_id : game.player_x_id;
      const iso = this.now().toISOString();
      const res = this.db
        .prepare(
          `UPDATE c4_games SET state = 'closed', winner_id = ?, next_player_id = NULL, version = version + 1, updated_at = ?
           WHERE id = ? AND version = ?`,
        )
        .run(winnerId, iso, game.id, game.version);
      if (res.changes !== 1) {
        throw conflict('The board changed since you looked. Reload and try again.', 'stale_turn');
      }
      return this.view(this.gameFor(actor, game.id));
    })();
  }
}

type Body = Record<string, unknown>;

export function connect4Routes(app: FastifyInstance, db: Db, c4: Connect4Service, now: () => Date) {
  const key = (h: unknown) => (typeof h === 'string' ? h : undefined);

  app.get('/api/games/connect4', async (req) => c4.list(requireActor(req)));

  app.get<{ Params: { id: string } }>('/api/games/connect4/:id', async (req) => ({
    game: c4.get(requireActor(req), req.params.id),
  }));

  app.post('/api/games/connect4', async (req, reply) => {
    const actor = requireActor(req);
    const body = (req.body ?? {}) as Body;
    const result = idempotent(
      db,
      {
        actorId: actor.id,
        operation: 'c4.create',
        key: key(req.headers['idempotency-key']),
        payload: { opponentId: body.opponentId ?? null },
        now: now(),
        authorize: () => c4.requireGamesRoomAccess(actor),
      },
      () => ({ status: 201, body: { game: c4.create(actor, { opponentId: body.opponentId }) } }),
    );
    if (result.replayed) reply.header('idempotent-replayed', 'true');
    reply.code(result.status);
    return result.body;
  });

  app.post<{ Params: { id: string } }>('/api/games/connect4/:id/moves', async (req, reply) => {
    const actor = requireActor(req);
    const body = (req.body ?? {}) as Body;
    const result = idempotent(
      db,
      {
        actorId: actor.id,
        operation: `c4.move:${req.params.id}`,
        key: key(req.headers['idempotency-key']),
        payload: { col: body.col ?? null, expectedSeq: body.expectedSeq ?? null },
        now: now(),
        authorize: () => c4.requireAccess(actor, req.params.id),
      },
      () => ({
        status: 201,
        body: {
          game: c4.move(actor, req.params.id, { col: body.col, expectedSeq: body.expectedSeq }),
        },
      }),
    );
    if (result.replayed) reply.header('idempotent-replayed', 'true');
    reply.code(result.status);
    return result.body;
  });

  app.post<{ Params: { id: string } }>('/api/games/connect4/:id/forfeit', async (req, reply) => {
    const actor = requireActor(req);
    const body = (req.body ?? {}) as Body;
    const result = idempotent(
      db,
      {
        actorId: actor.id,
        operation: `c4.forfeit:${req.params.id}`,
        key: key(req.headers['idempotency-key']),
        payload: body,
        now: now(),
        authorize: () => c4.requireAccess(actor, req.params.id),
      },
      () => ({ status: 200, body: { game: c4.forfeit(actor, req.params.id) } }),
    );
    if (result.replayed) reply.header('idempotent-replayed', 'true');
    reply.code(result.status);
    return result.body;
  });
}
