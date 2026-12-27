/** Offline logical backup. No credentials, queued deliveries or idempotency response bodies. */
import { audit } from '../audit.js';
import { hashPassword } from '../auth/crypto.js';
import { BUDGET_BOUNDS } from '../budgets/service.js';
import type { Db } from '../db/index.js';
import { MIGRATIONS } from '../db/schema.js';
import { badRequest, conflict } from '../domain/errors.js';
import { newId } from '../domain/ids.js';
import { displayName, githubUrl, handle } from '../domain/validate.js';
import { C4_COLS, C4_ROWS, dropDisc, emptyBoard, hasWinner } from '../game/connect4.js';
import { RETENTION_BOUNDS } from '../retention.js';
import { MAX_PINS } from '../rooms/service.js';
import { MAX_EDGES, validGraph } from '../tasks/prerequisites.js';
import { CHECK_MAX, MAX_CHECKS } from '../tasks/service.js';

const FORMAT = 'commonroom-backup-v1';
const BACKUP_SCHEMA_VERSION = 15;
// Explicit table allowlist. Never select passwords, session/token/code hashes or receipt bodies.
const TABLES = [
  'workspaces',
  'principals',
  'budgets',
  'rooms',
  'room_members',
  'room_reads',
  'mutes',
  'messages',
  'reactions',
  'pins',
  'tasks',
  'task_prerequisites',
  'task_events',
  'task_checks',
  'approvals',
  'games',
  'game_turns',
  'c4_games',
  'c4_moves',
  'audit_events',
  'retention_settings',
] as const;
const EPHEMERAL = [
  'agent_credentials',
  'pairing_codes',
  'sessions',
  'deliveries',
  'idempotency_receipts',
  'checkins',
  // Status lines expire within a day; a restored workspace starts with none.
  'statuses',
] as const;
type Table = (typeof TABLES)[number];
const ALLOWED_COLUMNS: Record<Table, readonly string[]> = {
  workspaces: ['id', 'name', 'created_at'],
  principals: [
    'id',
    'workspace_id',
    'kind',
    'handle',
    'display_name',
    'role',
    'sponsor_id',
    'status',
    'created_at',
  ],
  budgets: [
    'principal_id',
    'checkins_per_day',
    'posts_per_hour',
    'cafe_posts_per_day',
    'quiet_start',
    'quiet_end',
  ],
  rooms: ['id', 'workspace_id', 'kind', 'name', 'created_at'],
  room_members: ['room_id', 'principal_id'],
  room_reads: ['room_id', 'principal_id', 'last_read_id'],
  mutes: ['principal_id', 'target_type', 'target_id', 'created_at'],
  messages: [
    'id',
    'room_id',
    'author_id',
    'thread_root_id',
    'body',
    'created_at',
    'edited_at',
    'deleted_at',
  ],
  reactions: ['message_id', 'principal_id', 'emoji'],
  pins: ['message_id', 'room_id', 'pinned_by', 'pinned_at'],
  tasks: [
    'id',
    'workspace_id',
    'title',
    'criteria',
    'state',
    'version',
    'created_by',
    'claimant_id',
    'claim_generation',
    'lease_expires_at',
    'renewals',
    'evidence_revision',
    'review_required',
    'reviewer_id',
    'peer_id',
    'due_on',
    'github_url',
    'created_at',
    'updated_at',
  ],
  task_prerequisites: ['workspace_id', 'task_id', 'prerequisite_id'],
  task_events: [
    'id',
    'task_id',
    'actor_id',
    'kind',
    'body',
    'claim_generation',
    'evidence_revision',
    'stale',
    'created_at',
    'check_id',
  ],
  task_checks: [
    'id',
    'task_id',
    'position',
    'text',
    'created_by',
    'created_at',
    'done_by',
    'done_at',
  ],
  approvals: [
    'id',
    'workspace_id',
    'requested_by',
    'action',
    'params_json',
    'scope',
    'task_id',
    'version',
    'expires_at',
    'decision',
    'decided_by',
    'decided_at',
    'created_at',
  ],
  games: ['id', 'room_id', 'day', 'theme', 'target_length', 'state', 'version', 'created_at'],
  game_turns: ['id', 'game_id', 'principal_id', 'kind', 'word', 'seq', 'created_at'],
  c4_games: [
    'id',
    'room_id',
    'player_x_id',
    'player_o_id',
    'state',
    'winner_id',
    'next_player_id',
    'version',
    'created_at',
    'updated_at',
  ],
  c4_moves: ['id', 'game_id', 'principal_id', 'col', 'seq', 'created_at'],
  audit_events: ['id', 'workspace_id', 'actor_id', 'action', 'target', 'created_at'],
  retention_settings: [
    'workspace_id',
    'receipt_days',
    'delivery_days',
    'checkin_days',
    'audit_days',
    'updated_at',
  ],
};
type Value = string | number | null;
type Row = Record<string, Value>;
export interface WorkspaceBackup {
  format: typeof FORMAT;
  schemaVersion: number;
  tables: Record<Table, Row[]>;
}
interface Column {
  name: string;
  type: string;
  notnull: number;
  pk: number;
}
function columns(db: Db, table: Table): Column[] {
  const cols = (db.pragma(`table_info(${table})`) as Column[]).filter(
    (c) => !(table === 'principals' && c.name === 'password_hash'),
  );
  const permitted = ALLOWED_COLUMNS[table];
  if (cols.length !== permitted.length || cols.some((c) => !permitted.includes(c.name)))
    invalid(`unrecognized ${table} schema`);
  return cols;
}
function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  return (
    Object.keys(value).length === expected.length && expected.every((k) => Object.hasOwn(value, k))
  );
}
function invalid(message: string): never {
  throw badRequest(`Invalid backup: ${message}`, 'invalid_backup');
}
function checkSchema(db: Db) {
  if (
    MIGRATIONS.length !== BACKUP_SCHEMA_VERSION ||
    db.pragma('user_version', { simple: true }) !== BACKUP_SCHEMA_VERSION
  )
    invalid('unsupported database schema');
  const names = db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];
  const expected = new Set<string>([...TABLES, ...EPHEMERAL]);
  if (names.length !== expected.size || names.some((row) => !expected.has(row.name)))
    invalid('unsupported backup table set');
}
/** Read a consistent snapshot. Exports all private room contents: store the file privately. */
export function exportWorkspace(db: Db): WorkspaceBackup {
  checkSchema(db);
  return db.transaction(() => {
    const tables = {} as Record<Table, Row[]>;
    for (const table of TABLES) {
      const names = columns(db, table).map((c) => c.name);
      tables[table] = db.prepare(`SELECT ${names.join(',')} FROM ${table}`).all() as Row[];
    }
    const backup = { format: FORMAT, schemaVersion: BACKUP_SCHEMA_VERSION, tables } as const;
    validateBackup(db, backup);
    return backup;
  })();
}
function validateBackup(db: Db, value: unknown): asserts value is WorkspaceBackup {
  if (
    !plainObject(value) ||
    !exactKeys(value, ['format', 'schemaVersion', 'tables']) ||
    value.format !== FORMAT ||
    value.schemaVersion !== BACKUP_SCHEMA_VERSION ||
    !plainObject(value.tables) ||
    !exactKeys(value.tables, TABLES)
  )
    invalid('wrong format or schema');
  for (const table of TABLES) {
    const rows = value.tables[table];
    const cols = columns(db, table);
    if (!Array.isArray(rows)) invalid(`missing ${table}`);
    for (const row of rows) {
      if (
        !plainObject(row) ||
        !exactKeys(
          row,
          cols.map((c) => c.name),
        )
      )
        invalid(`invalid ${table} columns`);
      for (const c of cols) {
        const v = row[c.name];
        if (v === null && c.notnull === 0 && c.pk === 0) continue;
        if (c.type === 'TEXT' && typeof v === 'string') continue;
        if (c.type === 'INTEGER' && typeof v === 'number' && Number.isSafeInteger(v)) continue;
        invalid(`invalid ${table}.${c.name}`);
      }
    }
  }
  const tables = value.tables as Record<Table, Row[]>;
  if (tables.workspaces.length !== 1) invalid('exactly one workspace is required');
  const workspaceId = tables.workspaces[0]?.id;
  for (const table of [
    'principals',
    'rooms',
    'tasks',
    'task_prerequisites',
    'approvals',
    'audit_events',
    'retention_settings',
  ] as const) {
    if (tables[table].some((row) => row.workspace_id !== workspaceId))
      invalid('cross-workspace records');
  }
  if (tables.retention_settings.length > 1)
    invalid('at most one retention settings row is allowed');
  for (const rs of tables.retention_settings) {
    for (const [value, bounds] of [
      [rs.receipt_days, RETENTION_BOUNDS.receiptDays],
      [rs.delivery_days, RETENTION_BOUNDS.deliveryDays],
      [rs.checkin_days, RETENTION_BOUNDS.checkinDays],
      [rs.audit_days, RETENTION_BOUNDS.auditDays],
    ] as const) {
      if (typeof value !== 'number' || value < bounds.min || value > bounds.max)
        invalid('retention settings outside allowed bounds');
    }
  }
  const owners = tables.principals.filter((row) => row.role === 'owner');
  if (owners.length !== 1 || owners[0]?.kind !== 'human' || owners[0]?.status !== 'active')
    invalid('exactly one active human owner is required');
  const principalMap = new Map(tables.principals.map((row) => [row.id, row]));
  for (const row of tables.principals) {
    handle(row.handle);
    displayName(row.display_name);
    if (row.kind === 'agent' && principalMap.get(row.sponsor_id)?.kind !== 'human')
      invalid('agent sponsor is not human');
  }
  const roomIds = new Set(tables.rooms.map((row) => row.id));
  const membership = new Set(
    tables.room_members.map((row) => JSON.stringify([row.room_id, row.principal_id])),
  );
  for (const budget of tables.budgets) {
    if (principalMap.get(budget.principal_id)?.kind !== 'agent')
      invalid('budget must belong to an agent');
    for (const [value, bounds] of [
      [budget.checkins_per_day, BUDGET_BOUNDS.checkinsPerDay],
      [budget.posts_per_hour, BUDGET_BOUNDS.postsPerHour],
      [budget.cafe_posts_per_day, BUDGET_BOUNDS.cafePostsPerDay],
    ] as const) {
      if (typeof value !== 'number' || value < bounds.min || value > bounds.max)
        invalid('budget outside allowed bounds');
    }
    const start = budget.quiet_start,
      end = budget.quiet_end;
    const hhmm = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
    if (
      !(start === null && end === null) &&
      !(
        typeof start === 'string' &&
        typeof end === 'string' &&
        hhmm.test(start) &&
        hhmm.test(end) &&
        start !== end
      )
    )
      invalid('invalid quiet hours');
  }
  for (const mute of tables.mutes) {
    if (!principalMap.has(mute.principal_id)) invalid('unknown mute owner');
    // Leaving a room clears its mute, so a restored mute must belong to a current member.
    if (
      mute.target_type === 'room' &&
      roomIds.has(mute.target_id) &&
      membership.has(JSON.stringify([mute.target_id, mute.principal_id]))
    )
      continue;
    if (
      mute.target_type === 'principal' &&
      principalMap.has(mute.target_id) &&
      mute.target_id !== mute.principal_id
    )
      continue;
    invalid('unknown or invalid mute target');
  }
  const messages = new Map(tables.messages.map((row) => [row.id, row]));
  for (const row of tables.messages) {
    if (row.deleted_at !== null && (row.body !== '' || row.edited_at !== null))
      invalid('a deleted message keeps no text');
    if (row.thread_root_id !== null) {
      const root = messages.get(row.thread_root_id);
      if (!root || root.room_id !== row.room_id || root.thread_root_id !== null)
        invalid('thread root is not in its room');
    }
  }
  for (const read of tables.room_reads) {
    // A read marker belongs to a current member, and points at a message in that room (or none).
    if (!membership.has(JSON.stringify([read.room_id, read.principal_id])))
      invalid('read marker for someone not in the room');
    if (read.last_read_id !== null && messages.get(read.last_read_id)?.room_id !== read.room_id)
      invalid('read marker is not a message in its room');
  }
  const pinsPerRoom = new Map<Value | undefined, number>();
  for (const pin of tables.pins) {
    const msg = messages.get(pin.message_id);
    if (!msg || msg.room_id !== pin.room_id || msg.thread_root_id !== null)
      invalid('pin is not a top-level message of its room');
    if (!principalMap.has(pin.pinned_by)) invalid('unknown pin author');
    const n = (pinsPerRoom.get(pin.room_id) ?? 0) + 1;
    if (n > MAX_PINS) invalid('too many pins in a room');
    pinsPerRoom.set(pin.room_id, n);
  }
  for (const e of tables.task_events) {
    if (e.check_id !== null && !(typeof e.kind === 'string' && e.kind.startsWith('check_')))
      invalid('only checklist history can name a checklist item');
  }
  const states = new Map(tables.tasks.map((t) => [t.id, t.state]));
  const edges = new Map<string, string>();
  if (tables.task_prerequisites.length > MAX_EDGES) invalid('too many prerequisites');
  for (const edge of tables.task_prerequisites) {
    const { task_id: id, prerequisite_id: target } = edge;
    if (
      typeof id !== 'string' ||
      typeof target !== 'string' ||
      !id ||
      !target ||
      !states.has(id) ||
      !states.has(target) ||
      edges.has(id)
    )
      invalid('invalid prerequisite');
    if (states.get(id) !== 'todo' && states.get(target) !== 'done')
      invalid('unfinished prerequisite on started task');
    edges.set(id, target);
  }
  if (!validGraph(edges)) invalid('cyclic or overlong prerequisite chain');
  const taskIds = new Set(tables.tasks.map((row) => row.id));
  for (const t of tables.tasks) {
    if (t.github_url !== null && githubUrl(t.github_url) !== t.github_url) {
      invalid('non-canonical github_url');
    }
  }
  const checksPerTask = new Map<Value | undefined, number>();
  for (const c of tables.task_checks) {
    if (!taskIds.has(c.task_id)) invalid('checklist item for an unknown task');
    if (!principalMap.has(c.created_by)) invalid('unknown checklist author');
    if ((c.done_by === null) !== (c.done_at === null)) invalid('half-ticked checklist item');
    if (c.done_by !== null && !principalMap.has(c.done_by)) invalid('unknown checklist ticker');
    if (typeof c.text !== 'string' || c.text.length < 1 || c.text.length > CHECK_MAX)
      invalid('invalid checklist text');
    const n = (checksPerTask.get(c.task_id) ?? 0) + 1;
    if (n > MAX_CHECKS) invalid('too many checklist items on a task');
    checksPerTask.set(c.task_id, n);
  }
  const roomMap = new Map(tables.rooms.map((row) => [row.id, row]));
  const c4GameMap = new Map<Value | undefined, Row>();
  for (const g of tables.c4_games) {
    if (roomMap.get(g.room_id)?.kind !== 'game') {
      invalid('Connect Four game must belong to a games room');
    }
    if (typeof g.version !== 'number' || !Number.isInteger(g.version) || g.version < 1) {
      invalid('invalid Connect Four version');
    }
    if (
      !principalMap.has(g.player_x_id) ||
      !principalMap.has(g.player_o_id) ||
      g.player_x_id === g.player_o_id
    ) {
      invalid('invalid Connect Four players');
    }
    if (g.state !== 'open' && g.state !== 'won' && g.state !== 'draw' && g.state !== 'closed') {
      invalid('invalid Connect Four state');
    }
    if (g.winner_id !== null && g.winner_id !== g.player_x_id && g.winner_id !== g.player_o_id) {
      invalid('invalid Connect Four winner');
    }
    if (g.state === 'open') {
      if (g.winner_id !== null) invalid('open Connect Four game cannot have a winner');
      if (g.next_player_id !== g.player_x_id && g.next_player_id !== g.player_o_id) {
        invalid('open Connect Four game needs a valid next player');
      }
    } else if (g.next_player_id !== null) {
      invalid('finished Connect Four game cannot have a next player');
    }
    if (g.state === 'won' && g.winner_id === null) {
      invalid('won Connect Four game needs a winner');
    }
    if (g.state === 'draw' && g.winner_id !== null) {
      invalid('draw Connect Four game cannot have a winner');
    }
    c4GameMap.set(g.id, g);
  }
  const c4MovesByGame = new Map<Value | undefined, Row[]>();
  for (const m of tables.c4_moves) {
    const g = c4GameMap.get(m.game_id);
    if (!g) invalid('Connect Four move for an unknown game');
    if (m.principal_id !== g.player_x_id && m.principal_id !== g.player_o_id) {
      invalid('Connect Four move by non-player');
    }
    if (typeof m.col !== 'number' || !Number.isInteger(m.col) || m.col < 0 || m.col >= C4_COLS) {
      invalid('Connect Four move column out of range');
    }
    if (typeof m.seq !== 'number' || !Number.isInteger(m.seq) || m.seq < 1) {
      invalid('invalid Connect Four move sequence');
    }
    const list = c4MovesByGame.get(m.game_id) ?? [];
    list.push(m);
    c4MovesByGame.set(m.game_id, list);
  }
  for (const [gameId, g] of c4GameMap) {
    const moves = c4MovesByGame.get(gameId) ?? [];
    moves.sort((a, b) => (a.seq as number) - (b.seq as number));
    const board = emptyBoard();
    let winnerMark: 'X' | 'O' | null = null;
    for (let i = 0; i < moves.length; i++) {
      if (winnerMark !== null) invalid('Connect Four move after winning move');
      const m = moves[i] as Row;
      if (m.seq !== i + 1) invalid('Connect Four move sequence gap');
      const expected = i % 2 === 0 ? g.player_x_id : g.player_o_id;
      if (m.principal_id !== expected) invalid('Connect Four move out of turn');
      const mark = m.principal_id === g.player_x_id ? 'X' : 'O';
      if (dropDisc(board, m.col as number, mark) === -1) {
        invalid('Connect Four column overflow');
      }
      if (hasWinner(board, mark)) winnerMark = mark;
    }
    if (g.state === 'won') {
      const expectedWinner =
        winnerMark === 'X' ? g.player_x_id : winnerMark === 'O' ? g.player_o_id : null;
      if (!expectedWinner || g.winner_id !== expectedWinner) {
        invalid('won Connect Four game does not match board');
      }
    } else if (g.state === 'draw') {
      if (winnerMark !== null || moves.length !== C4_ROWS * C4_COLS) {
        invalid('draw Connect Four game does not match board');
      }
    } else if (winnerMark !== null || moves.length >= C4_ROWS * C4_COLS) {
      invalid('unfinished Connect Four game already ended');
    }
    if (g.state === 'open') {
      const expectedNext = moves.length % 2 === 0 ? g.player_x_id : g.player_o_id;
      if (g.next_player_id !== expectedNext) invalid('Connect Four next player mismatch');
    }
  }
}
/**
 * Older files lack what was added since: schema 4 has no tasks.peer_id (no second opinion), schemas
 * 4 and 5 have no tasks.due_on (no due day), schemas before 8 have no pins and schemas before 9
 * no task checklists (nor task_events.check_id); schemas before 10 have no read markers;
 * schemas before 11 have no message edit or delete times; schemas before 12 have no
 * retention_settings; schemas before 13 have no tasks.github_url; schemas before 14 have no
 * Connect Four games (c4_games, c4_moves). Schema 7 only added the status table, which backups
 * never carry.
 * Fill these in as null or empty so an older backup still restores; anything else about the file
 * is checked as usual.
 */
function upgradeBackup(value: unknown): unknown {
  if (!plainObject(value) || !plainObject(value.tables)) return value;
  const from = value.schemaVersion;
  if (typeof from !== 'number' || !Number.isInteger(from) || from < 4 || from > 14) return value;
  const tables: Record<string, unknown> = { ...value.tables };
  if (!Object.hasOwn(tables, 'task_prerequisites')) tables.task_prerequisites = [];
  const tasks = tables.tasks;
  if (!Array.isArray(tasks)) return value;
  const added: Record<string, null> = from < 13 ? { github_url: null } : {};
  if (from === 4 || from === 5) added.due_on = null;
  if (from === 4) added.peer_id = null;
  tables.tasks = tasks.map((row) => {
    if (!plainObject(row)) return row;
    const out = { ...row };
    for (const [k, v] of Object.entries(added)) if (!Object.hasOwn(out, k)) out[k] = v;
    return out;
  });
  if (from < 8 && !Object.hasOwn(tables, 'pins')) tables.pins = [];
  if (!Object.hasOwn(tables, 'task_checks')) tables.task_checks = [];
  // No read markers yet: everyone sees the room's messages as unread once after the restore.
  if (!Object.hasOwn(tables, 'room_reads')) tables.room_reads = [];
  if (!Object.hasOwn(tables, 'retention_settings')) tables.retention_settings = [];
  if (!Object.hasOwn(tables, 'c4_games')) tables.c4_games = [];
  if (!Object.hasOwn(tables, 'c4_moves')) tables.c4_moves = [];
  const messages = tables.messages;
  if (!Array.isArray(messages)) return value;
  tables.messages = messages.map((row) =>
    plainObject(row) && !Object.hasOwn(row, 'edited_at')
      ? { ...row, edited_at: null, deleted_at: null }
      : row,
  );
  const events = tables.task_events;
  if (!Array.isArray(events)) return value;
  tables.task_events = events.map((row) =>
    plainObject(row) && !Object.hasOwn(row, 'check_id') ? { ...row, check_id: null } : row,
  );
  return { ...value, schemaVersion: BACKUP_SCHEMA_VERSION, tables };
}
/** Restore only to an empty, migrated install. New password required; non-owner humans stay locked
 * until the operator resets them; agents need fresh pairing. Historic content is preserved. */
export function restoreWorkspace(
  db: Db,
  backup: unknown,
  ownerPassword: string,
): { ownerHandle: string } {
  checkSchema(db);
  if (typeof ownerPassword !== 'string' || ownerPassword.length < 10 || ownerPassword.length > 200)
    throw badRequest('New owner password must be 10 to 200 characters.');
  backup = upgradeBackup(backup);
  validateBackup(db, backup);
  const owner = backup.tables.principals.find((row) => row.role === 'owner');
  if (!owner || typeof owner.handle !== 'string') invalid('owner missing');
  const passwordHash = hashPassword(ownerPassword);
  return db
    .transaction(() => {
      for (const table of [...TABLES, ...EPHEMERAL]) {
        if (db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get())
          throw conflict('Restore requires an empty install.', 'restore_not_empty');
      }
      // Accounts and message threads can point at rows later in this same snapshot. Commit checks all FKs.
      db.pragma('defer_foreign_keys = ON');
      for (const table of TABLES) {
        const names = columns(db, table).map((c) => c.name);
        const insert = db.prepare(
          `INSERT INTO ${table} (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`,
        );
        for (const row of backup.tables[table]) insert.run(...names.map((name) => row[name]));
      }
      db.prepare('UPDATE principals SET password_hash = ? WHERE id = ?').run(
        passwordHash,
        owner.id,
      );
      // A restore is a new session for every agent: don't preserve an in-flight claim's authority.
      const claims = db
        .prepare("SELECT id, claim_generation FROM tasks WHERE state IN ('claimed','blocked')")
        .all() as { id: string; claim_generation: number }[];
      const now = new Date();
      db.prepare(
        "UPDATE tasks SET state = 'needs_handoff', claim_generation = claim_generation + 1, version = version + 1, lease_expires_at = NULL, renewals = 0, updated_at = ? WHERE state IN ('claimed','blocked')",
      ).run(now.toISOString());
      const event = db.prepare(
        'INSERT INTO task_events (id,task_id,actor_id,kind,body,claim_generation,created_at) VALUES (?,?,?,?,?,?,?)',
      );
      for (const claim of claims)
        event.run(
          newId(),
          claim.id,
          owner.id,
          'restore',
          'Restored from offline backup; needs handoff',
          claim.claim_generation + 1,
          now.toISOString(),
        );
      audit(
        db,
        String(owner.workspace_id),
        String(owner.id),
        'workspace.restore',
        String(owner.workspace_id),
        now,
      );
      if ((db.pragma('foreign_key_check') as unknown[]).length !== 0) invalid('broken references');
      return { ownerHandle: owner.handle as string };
    })
    .immediate();
}

/** Offline operator can unlock a restored human member exactly once with a fresh password. */
export function unlockRestoredMember(db: Db, memberHandle: string, password: string): void {
  checkSchema(db);
  const name = handle(memberHandle);
  if (typeof password !== 'string' || password.length < 10 || password.length > 200)
    throw badRequest('New password must be 10 to 200 characters.');
  const hashed = hashPassword(password);
  db.transaction(() => {
    const owner = db
      .prepare(
        "SELECT id,workspace_id FROM principals WHERE role='owner' AND kind='human' AND status='active'",
      )
      .all() as { id: string; workspace_id: string }[];
    if (owner.length !== 1 || !owner[0]) throw conflict('One active owner required.');
    const member = db
      .prepare(
        "SELECT id FROM principals WHERE workspace_id=? AND handle=? AND role='member' AND kind='human' AND status='active' AND password_hash IS NULL",
      )
      .get(owner[0].workspace_id, name) as { id: string } | undefined;
    if (!member) throw conflict('No locked restored active human with this handle.');
    db.prepare('UPDATE principals SET password_hash=? WHERE id=?').run(hashed, member.id);
    audit(db, owner[0].workspace_id, owner[0].id, 'member.restore_unlock', member.id, new Date());
  }).immediate();
}
