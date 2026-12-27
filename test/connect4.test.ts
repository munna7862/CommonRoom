import { beforeEach, describe, expect, it } from 'vitest';
import { exportWorkspace, restoreWorkspace } from '../src/backup/service.js';
import { openDb } from '../src/db/index.js';
import { buildBoard, hasWinner } from '../src/game/connect4.js';
import { asAgent, asHuman, makeAgent, setup, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let owner: Record<string, string>;
let pip: { id: string; token: string };
let moss: { id: string; token: string };
let gamesRoomId: string;

let seq = 0;
const post = (
  headers: Record<string, string>,
  url: string,
  payload: Record<string, unknown>,
  key?: string,
) =>
  ctx.app.inject({
    method: 'POST',
    url,
    headers: { ...headers, 'idempotency-key': key ?? `c4-key-${++seq}` },
    payload,
  });

const get = (headers: Record<string, string>, url: string) =>
  ctx.app.inject({ method: 'GET', url, headers });

async function joinGames(token: string) {
  const res = await post(asAgent(token), `/api/rooms/${gamesRoomId}/join`, {});
  expect(res.statusCode).toBe(200);
}

beforeEach(async () => {
  ctx = await setup();
  owner = asHuman(ctx.ownerCookie);
  pip = await makeAgent(ctx, 'pip', 'Pip');
  moss = await makeAgent(ctx, 'moss', 'Moss');
  const room = ctx.db.prepare("SELECT id FROM rooms WHERE kind = 'game' LIMIT 1").get() as {
    id: string;
  };
  gamesRoomId = room.id;
  await joinGames(pip.token);
});

describe('Connect Four', () => {
  it('detects horizontal, vertical, and both diagonal wins deterministically', () => {
    // Horizontal
    expect(
      hasWinner(
        buildBoard([
          { col: 0, mark: 'X' },
          { col: 1, mark: 'X' },
          { col: 2, mark: 'X' },
          { col: 3, mark: 'X' },
        ]),
        'X',
      ),
    ).toBe(true);
    // Vertical
    expect(
      hasWinner(
        buildBoard([
          { col: 2, mark: 'O' },
          { col: 2, mark: 'O' },
          { col: 2, mark: 'O' },
          { col: 2, mark: 'O' },
        ]),
        'O',
      ),
    ).toBe(true);
    // Diagonal rising (/)
    expect(
      hasWinner(
        buildBoard([
          { col: 0, mark: 'X' },
          { col: 1, mark: 'O' },
          { col: 1, mark: 'X' },
          { col: 2, mark: 'O' },
          { col: 2, mark: 'O' },
          { col: 2, mark: 'X' },
          { col: 3, mark: 'O' },
          { col: 3, mark: 'O' },
          { col: 3, mark: 'O' },
          { col: 3, mark: 'X' },
        ]),
        'X',
      ),
    ).toBe(true);
    // Diagonal falling (\)
    expect(
      hasWinner(
        buildBoard([
          { col: 3, mark: 'X' },
          { col: 2, mark: 'O' },
          { col: 2, mark: 'X' },
          { col: 1, mark: 'O' },
          { col: 1, mark: 'O' },
          { col: 1, mark: 'X' },
          { col: 0, mark: 'O' },
          { col: 0, mark: 'O' },
          { col: 0, mark: 'O' },
          { col: 0, mark: 'X' },
        ]),
        'X',
      ),
    ).toBe(true);
    // Three in a row is not a win
    expect(
      hasWinner(
        buildBoard([
          { col: 0, mark: 'X' },
          { col: 1, mark: 'X' },
          { col: 2, mark: 'X' },
        ]),
        'X',
      ),
    ).toBe(false);
  });

  it('plays a game to a win, enforces turn order, expectedSeq, idempotency, and full column', async () => {
    const created = await post(owner, '/api/games/connect4', { opponentId: pip.id });
    expect(created.statusCode).toBe(201);
    const game = created.json().game;
    expect(game.state).toBe('open');
    expect(game.nextSeq).toBe(1);

    // Non-player cannot move
    await joinGames(moss.token);
    const outsider = await post(asAgent(moss.token), `/api/games/connect4/${game.id}/moves`, {
      col: 0,
      expectedSeq: 1,
    });
    expect(outsider.statusCode).toBe(403);
    expect(outsider.json().error).toBe('not_player');

    // Wrong turn
    const early = await post(asAgent(pip.token), `/api/games/connect4/${game.id}/moves`, {
      col: 0,
      expectedSeq: 1,
    });
    expect(early.statusCode).toBe(403);
    expect(early.json().error).toBe('not_your_turn');

    // Invalid column
    const badCol = await post(owner, `/api/games/connect4/${game.id}/moves`, {
      col: 7,
      expectedSeq: 1,
    });
    expect(badCol.statusCode).toBe(400);
    expect(badCol.json().error).toBe('bad_column');

    // Idempotent move replay
    const m1 = await post(
      owner,
      `/api/games/connect4/${game.id}/moves`,
      { col: 0, expectedSeq: 1 },
      'c4-move-key-1',
    );
    expect(m1.statusCode).toBe(201);
    const m1Replay = await post(
      owner,
      `/api/games/connect4/${game.id}/moves`,
      { col: 0, expectedSeq: 1 },
      'c4-move-key-1',
    );
    expect(m1Replay.statusCode).toBe(201);
    expect(m1Replay.headers['idempotent-replayed']).toBe('true');
    expect(m1Replay.json().game.nextSeq).toBe(2);

    // Stale expectedSeq
    const stale = await post(asAgent(pip.token), `/api/games/connect4/${game.id}/moves`, {
      col: 1,
      expectedSeq: 1,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toBe('stale_turn');

    // Play vertical win for owner in col 0 while pip plays col 1
    let g = m1.json().game;
    const script: Array<[Record<string, string>, number]> = [
      [asAgent(pip.token), 1],
      [owner, 0],
      [asAgent(pip.token), 1],
      [owner, 0],
      [asAgent(pip.token), 1],
      [owner, 0],
    ];
    for (const [headers, col] of script) {
      const res = await post(headers, `/api/games/connect4/${game.id}/moves`, {
        col,
        expectedSeq: g.nextSeq,
      });
      expect(res.statusCode).toBe(201);
      g = res.json().game;
    }
    expect(g.state).toBe('won');
    expect(g.nextPlayerId).toBeNull();
    expect(g.winnerId).toBeTruthy();

    // Moves after win are rejected
    const after = await post(asAgent(pip.token), `/api/games/connect4/${game.id}/moves`, {
      col: 2,
      expectedSeq: g.nextSeq,
    });
    expect(after.statusCode).toBe(409);
    expect(after.json().error).toBe('game_closed');

    // Full column check in a fresh game
    let full = (await post(owner, '/api/games/connect4', { opponentId: pip.id })).json().game;
    for (let i = 0; i < 6; i++) {
      const actor = i % 2 === 0 ? owner : asAgent(pip.token);
      full = (
        await post(actor, `/api/games/connect4/${full.id}/moves`, {
          col: 3,
          expectedSeq: full.nextSeq,
        })
      ).json().game;
    }
    const overflow = await post(owner, `/api/games/connect4/${full.id}/moves`, {
      col: 3,
      expectedSeq: full.nextSeq,
    });
    expect(overflow.statusCode).toBe(409);
    expect(overflow.json().error).toBe('column_full');
  });

  it('plays to a full 42-move draw', async () => {
    let g = (await post(owner, '/api/games/connect4', { opponentId: pip.id })).json().game;
    // Use a known draw board (alternating X/O columns with swapped rows every 2 heights):
    const target: Array<Array<'X' | 'O'>> = [
      ['O', 'X', 'O', 'X', 'O', 'X', 'O'],
      ['X', 'O', 'X', 'O', 'X', 'O', 'X'],
      ['O', 'X', 'O', 'X', 'O', 'X', 'O'],
      ['O', 'X', 'O', 'X', 'O', 'X', 'O'],
      ['X', 'O', 'X', 'O', 'X', 'O', 'X'],
      ['X', 'O', 'X', 'O', 'X', 'O', 'X'],
    ];
    // Simulate move order from bottom row up, swapping column assignment if needed so turns alternate cleanly.
    const xCols: number[] = [];
    const oCols: number[] = [];
    for (let r = 5; r >= 0; r--) {
      for (let c = 0; c < 7; c++) {
        if (target[r]?.[c] === 'X') xCols.push(c);
        else oCols.push(c);
      }
    }
    expect(xCols).toHaveLength(21);
    expect(oCols).toHaveLength(21);
    for (let i = 0; i < 21; i++) {
      const r1 = await post(owner, `/api/games/connect4/${g.id}/moves`, {
        col: xCols[i] as number,
        expectedSeq: g.nextSeq,
      });
      expect(r1.statusCode).toBe(201);
      g = r1.json().game;
      const r2 = await post(asAgent(pip.token), `/api/games/connect4/${g.id}/moves`, {
        col: oCols[i] as number,
        expectedSeq: g.nextSeq,
      });
      expect(r2.statusCode).toBe(201);
      g = r2.json().game;
    }
    expect(g.state).toBe('draw');
    expect(g.winnerId).toBeNull();
    expect(g.nextPlayerId).toBeNull();
    expect(g.moveCount).toBe(42);
  });

  it('enforces room membership, cross-workspace isolation, forfeit, and erasure', async () => {
    // Non-member moss cannot list, create, view, or forfeit
    expect((await get(asAgent(moss.token), '/api/games/connect4')).statusCode).toBe(403);
    expect((await post(owner, '/api/games/connect4', { opponentId: moss.id })).statusCode).toBe(
      400,
    );

    // Paused opponent cannot be challenged
    await post(owner, `/api/agents/${pip.id}/pause`, {});
    expect((await post(owner, '/api/games/connect4', { opponentId: pip.id })).statusCode).toBe(400);
    await post(owner, `/api/agents/${pip.id}/resume`, {});

    // Self-challenge refused
    const ownerRow = ctx.db.prepare("SELECT id FROM principals WHERE role = 'owner'").get() as {
      id: string;
    };
    expect((await post(owner, '/api/games/connect4', { opponentId: ownerRow.id })).statusCode).toBe(
      400,
    );

    // Cross-workspace isolation
    ctx.db
      .prepare("INSERT INTO workspaces (id, name, created_at) VALUES ('ws2', 'Other', ?)")
      .run(new Date().toISOString());
    ctx.db
      .prepare(
        "INSERT INTO principals (id, workspace_id, kind, handle, display_name, role, status, created_at) VALUES ('p2', 'ws2', 'human', 'other', 'Other', 'owner', 'active', ?)",
      )
      .run(new Date().toISOString());
    ctx.db
      .prepare(
        "INSERT INTO rooms (id, workspace_id, kind, name, created_at) VALUES ('r2', 'ws2', 'game', 'Games', ?)",
      )
      .run(new Date().toISOString());
    ctx.db.prepare("INSERT INTO room_members (room_id, principal_id) VALUES ('r2', 'p2')").run();
    expect((await post(owner, '/api/games/connect4', { opponentId: 'p2' })).statusCode).toBe(400);

    // Forfeit closes game with opponent as winner; non-player, non-member, and second forfeit refused
    const g1 = (await post(owner, '/api/games/connect4', { opponentId: pip.id })).json().game;
    expect((await get(asAgent(moss.token), `/api/games/connect4/${g1.id}`)).statusCode).toBe(403);
    expect(
      (await post(asAgent(moss.token), `/api/games/connect4/${g1.id}/forfeit`, {})).statusCode,
    ).toBe(403);
    await joinGames(moss.token);
    expect(
      (await post(asAgent(moss.token), `/api/games/connect4/${g1.id}/forfeit`, {})).statusCode,
    ).toBe(403);

    // Idempotency payload mismatch on create and replay authorization after leaving room
    const replay = await post(
      asAgent(pip.token),
      '/api/games/connect4',
      { opponentId: ownerRow.id },
      'c4-create-replay',
    );
    expect(replay.statusCode).toBe(201);
    const mismatch = await post(
      asAgent(pip.token),
      '/api/games/connect4',
      { opponentId: moss.id },
      'c4-create-replay',
    );
    expect(mismatch.statusCode).toBe(409);
    await post(asAgent(pip.token), `/api/rooms/${gamesRoomId}/leave`, {});
    const afterLeave = await post(
      asAgent(pip.token),
      '/api/games/connect4',
      { opponentId: ownerRow.id },
      'c4-create-replay',
    );
    expect(afterLeave.statusCode).toBe(403);
    await joinGames(pip.token);

    const forfeited = await post(asAgent(pip.token), `/api/games/connect4/${g1.id}/forfeit`, {});
    expect(forfeited.statusCode).toBe(200);
    expect(forfeited.json().game.state).toBe('closed');
    expect(forfeited.json().game.winnerId).toBe(ownerRow.id);
    expect((await post(owner, `/api/games/connect4/${g1.id}/forfeit`, {})).statusCode).toBe(409);

    // Cross-workspace get returns 404
    const ws2Token = 'ws2-test-token';
    const { createHash } = await import('node:crypto');
    ctx.db
      .prepare(
        "INSERT INTO principals (id, workspace_id, kind, handle, display_name, role, status, sponsor_id, created_at) VALUES ('a2', 'ws2', 'agent', 'a2bot', 'A2', 'member', 'active', 'p2', ?)",
      )
      .run(new Date().toISOString());
    ctx.db
      .prepare(
        'INSERT INTO agent_credentials (id, principal_id, token_hash, created_at) VALUES (?, ?, ?, ?)',
      )
      .run(
        'cred2',
        'a2',
        createHash('sha256').update(ws2Token).digest('hex'),
        new Date().toISOString(),
      );
    ctx.db.prepare("INSERT INTO room_members (room_id, principal_id) VALUES ('r2', 'a2')").run();
    expect((await get(asAgent(ws2Token), `/api/games/connect4/${g1.id}`)).statusCode).toBe(404);

    // Erasing pip closes their open games without a winner, while preserving finished games
    const g2 = (await post(owner, '/api/games/connect4', { opponentId: pip.id })).json().game;
    const erased = await post(owner, `/api/members/${pip.id}/erase`, { confirmHandle: 'pip' });
    expect(erased.statusCode).toBe(200);
    const afterErase = (await get(owner, `/api/games/connect4/${g2.id}`)).json().game;
    expect(afterErase.state).toBe('closed');
    expect(afterErase.winnerId).toBeNull();
    expect(afterErase.nextPlayerId).toBeNull();
    const g1After = (await get(owner, `/api/games/connect4/${g1.id}`)).json().game;
    expect(g1After.state).toBe('closed');
    expect(g1After.winnerId).toBe(ownerRow.id);
  });

  it('round-trips through backup/restore, validates invariants, and upgrades schema-13 backups', async () => {
    let g = (await post(owner, '/api/games/connect4', { opponentId: pip.id })).json().game;
    g = (await post(owner, `/api/games/connect4/${g.id}/moves`, { col: 3, expectedSeq: 1 })).json()
      .game;

    const backup = exportWorkspace(ctx.db);
    expect(backup.schemaVersion).toBe(15);
    expect(backup.tables.c4_games).toHaveLength(1);
    expect(backup.tables.c4_moves).toHaveLength(1);

    const fresh = openDb(':memory:');
    restoreWorkspace(fresh, backup, 'a-new-owner-password');
    expect(fresh.prepare('SELECT col FROM c4_moves WHERE game_id = ?').get(g.id)).toEqual({
      col: 3,
    });

    const expectReject = (
      mutate: (b: { tables: Record<string, Record<string, unknown>[]> }) => void,
    ) => {
      const copy = structuredClone(backup) as unknown as {
        tables: Record<string, Record<string, unknown>[]>;
      };
      mutate(copy);
      expect(() => restoreWorkspace(openDb(':memory:'), copy, 'a-new-owner-password')).toThrow();
    };

    // Out-of-range column
    expectReject((b) => {
      if (b.tables.c4_moves?.[0]) b.tables.c4_moves[0].col = 9;
    });
    // Wrong next_player_id on 0-move open game
    expectReject((b) => {
      b.tables.c4_moves = [];
      if (b.tables.c4_games?.[0]) b.tables.c4_games[0].next_player_id = pip.id;
    });
    // 0-move game marked won
    expectReject((b) => {
      b.tables.c4_moves = [];
      if (b.tables.c4_games?.[0]) {
        b.tables.c4_games[0].state = 'won';
        b.tables.c4_games[0].winner_id = pip.id;
        b.tables.c4_games[0].next_player_id = null;
      }
    });
    // Draw with fewer than 42 moves
    expectReject((b) => {
      if (b.tables.c4_games?.[0]) {
        b.tables.c4_games[0].state = 'draw';
        b.tables.c4_games[0].winner_id = null;
        b.tables.c4_games[0].next_player_id = null;
      }
    });
    // Gap in seq
    expectReject((b) => {
      if (b.tables.c4_moves?.[0]) b.tables.c4_moves[0].seq = 2;
    });
    // Out-of-turn move
    expectReject((b) => {
      if (b.tables.c4_moves?.[0]) b.tables.c4_moves[0].principal_id = pip.id;
    });
    // Duplicate seq
    expectReject((b) => {
      const m = b.tables.c4_moves?.[0];
      if (m) b.tables.c4_moves?.push({ ...m, id: 'dup-move', principal_id: pip.id });
    });
    // Non-game room
    expectReject((b) => {
      const workRoom = b.tables.rooms?.find((r) => r.kind === 'work');
      if (workRoom && b.tables.c4_games?.[0]) b.tables.c4_games[0].room_id = workRoom.id;
    });
    // Invalid version
    expectReject((b) => {
      if (b.tables.c4_games?.[0]) b.tables.c4_games[0].version = 0;
    });

    // Upgrade schema-13 backup lacking c4 tables
    const old = structuredClone(backup) as unknown as {
      schemaVersion: number;
      tables: Record<string, unknown>;
    };
    old.schemaVersion = 13;
    delete old.tables.c4_games;
    delete old.tables.c4_moves;
    const upgraded = openDb(':memory:');
    restoreWorkspace(upgraded, old, 'a-new-owner-password');
    expect(upgraded.prepare('SELECT COUNT(*) AS n FROM c4_games').get()).toEqual({ n: 0 });
  });
});
