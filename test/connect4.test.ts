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
    // Non-member moss cannot list, create, or view
    expect((await get(asAgent(moss.token), '/api/games/connect4')).statusCode).toBe(403);
    expect((await post(owner, '/api/games/connect4', { opponentId: moss.id })).statusCode).toBe(
      400,
    );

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

    // Forfeit closes game with opponent as winner
    const g1 = (await post(owner, '/api/games/connect4', { opponentId: pip.id })).json().game;
    const forfeited = await post(asAgent(pip.token), `/api/games/connect4/${g1.id}/forfeit`, {});
    expect(forfeited.statusCode).toBe(200);
    expect(forfeited.json().game.state).toBe('closed');
    expect(forfeited.json().game.winnerId).toBe(ownerRow.id);

    // Erasing pip closes their open games without a winner
    const g2 = (await post(owner, '/api/games/connect4', { opponentId: pip.id })).json().game;
    const erased = await post(owner, `/api/members/${pip.id}/erase`, { confirmHandle: 'pip' });
    expect(erased.statusCode).toBe(200);
    const afterErase = (await get(owner, `/api/games/connect4/${g2.id}`)).json().game;
    expect(afterErase.state).toBe('closed');
    expect(afterErase.winnerId).toBeNull();
    expect(afterErase.nextPlayerId).toBeNull();
  });

  it('round-trips through backup/restore, validates invariants, and upgrades schema-13 backups', async () => {
    let g = (await post(owner, '/api/games/connect4', { opponentId: pip.id })).json().game;
    g = (await post(owner, `/api/games/connect4/${g.id}/moves`, { col: 3, expectedSeq: 1 })).json()
      .game;

    const backup = exportWorkspace(ctx.db);
    expect(backup.schemaVersion).toBe(14);
    expect(backup.tables.c4_games).toHaveLength(1);
    expect(backup.tables.c4_moves).toHaveLength(1);

    const fresh = openDb(':memory:');
    restoreWorkspace(fresh, backup, 'a-new-owner-password');
    expect(fresh.prepare('SELECT col FROM c4_moves WHERE game_id = ?').get(g.id)).toEqual({
      col: 3,
    });

    // Reject out-of-range column in backup
    const badCol = structuredClone(backup) as unknown as {
      tables: { c4_moves: Record<string, unknown>[] };
    };
    if (badCol.tables.c4_moves[0]) badCol.tables.c4_moves[0].col = 9;
    expect(() => restoreWorkspace(openDb(':memory:'), badCol, 'a-new-owner-password')).toThrow();

    // Reject wrong next_player_id on 0-move open game
    const zeroMove = structuredClone(backup) as unknown as {
      tables: { c4_games: Record<string, unknown>[]; c4_moves: Record<string, unknown>[] };
    };
    zeroMove.tables.c4_moves = [];
    if (zeroMove.tables.c4_games[0]) zeroMove.tables.c4_games[0].next_player_id = pip.id;
    expect(() => restoreWorkspace(openDb(':memory:'), zeroMove, 'a-new-owner-password')).toThrow();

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
