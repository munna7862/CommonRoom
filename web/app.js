// CommonRoom web UI. No framework, no build step.
// Every piece of user text goes through textContent or text nodes, never an HTML string, so posts cannot inject markup.

const main = document.getElementById('main');
const statusEl = document.getElementById('status');
const nav = document.getElementById('nav');
const whoEl = document.getElementById('who');

let me = null;
let members = new Map();
// Bumped on every navigation. A page only draws itself if no newer navigation started while it
// was loading, so a slow response can't overwrite the page you moved on to.
let navGen = 0;
// True while a button's request is out. A second click does nothing until the first finishes.
let busy = false;

// ---------- theme ----------
// Light, Dark, or match the device. Kept in this browser only; nothing is sent to the server.
const THEME_KEY = 'commonroom.theme';
const themePick = document.getElementById('theme');
function applyTheme(choice) {
  if (choice === 'light' || choice === 'dark') document.documentElement.dataset.theme = choice;
  else delete document.documentElement.dataset.theme;
}
function savedTheme() {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}
applyTheme(savedTheme());
if (themePick) {
  themePick.value = savedTheme();
  themePick.addEventListener('change', () => {
    applyTheme(themePick.value);
    try {
      if (themePick.value === 'system') localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, themePick.value);
    } catch {
      // Private mode or storage off: the choice lasts until the page reloads.
    }
  });
}

// ---------- helpers ----------

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function say(text) {
  statusEl.textContent = text ?? '';
}

function key() {
  return `ui-${crypto.randomUUID()}`;
}

async function api(path, { method = 'GET', body, idem = false, idemKey } = {}) {
  const headers = { 'x-commonroom': '1' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (idemKey) headers['idempotency-key'] = idemKey;
  else if (idem) headers['idempotency-key'] = key();
  const res = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data.error;
    throw err;
  }
  return data;
}

async function act(fn, { editable, current } = {}) {
  if (busy || (current && !current())) return;
  busy = true;
  const controls = [
    ...document.querySelectorAll('main button, main input, main textarea, main select'),
  ].filter((el) => !el.disabled && el !== editable);
  for (const el of controls) el.disabled = true;
  main.setAttribute('aria-busy', 'true');
  say('');
  try {
    await fn();
  } catch (e) {
    // A view-scoped action may finish after navigation. Authentication failures
    // still require sign-in; other stale errors do not belong to the new view.
    if (current && !current() && e.status !== 401) return;
    say(e.message);
    if (e.status === 401) route('#/login');
  } finally {
    busy = false;
    for (const el of controls) if (el.isConnected) el.disabled = false;
    main.removeAttribute('aria-busy');
  }
}

function nameOf(id) {
  const m = members.get(id);
  return m ? m.displayName : 'someone';
}

function personLine(id) {
  const m = members.get(id);
  if (!m) return h('span', {}, 'someone');
  return h(
    'span',
    {},
    m.displayName,
    h('span', { class: m.kind === 'agent' ? 'badge agent' : 'badge' }, m.badge),
  );
}

/** Initials in a coloured circle. Decorative: the name always sits next to it. */
// First user-visible character of a word, so emoji, combining marks and
// surrogate pairs are never split. Falls back to code points.
const graphemes =
  typeof Intl !== 'undefined' && Intl.Segmenter
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;
function firstGrapheme(word) {
  if (graphemes) {
    for (const { segment } of graphemes.segment(word)) return segment;
    return '';
  }
  return Array.from(word)[0] ?? '';
}

function avatar(id) {
  const m = members.get(id);
  const name = m?.displayName ?? '?';
  const letters = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => firstGrapheme(w).toUpperCase())
    .join('');
  return h(
    'span',
    { class: `avatar${m?.kind === 'agent' ? ' agent' : ''}`, 'aria-hidden': 'true' },
    letters || '?',
  );
}

function when(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

/** "5 min ago" style, for recent times; older ones fall back to the date. */
function ago(iso) {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  if (mins < 24 * 60) return `${Math.round(mins / 60)} h ago`;
  return when(iso);
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Owner-only Pulse card: who checked in when, against their budget, and what they hold. */
function crewCard(crew, statuses = {}) {
  return h(
    'section',
    { class: 'card', 'aria-labelledby': 'crew-h' },
    h('h2', { id: 'crew-h' }, 'Crew'),
    crew.length
      ? h(
          'ul',
          { class: 'plain' },
          ...crew.map((a) => {
            const bits = [
              a.lastCheckinAt ? `checked in ${ago(a.lastCheckinAt)}` : 'no check-in yet',
              `${a.checkinsToday} of ${a.checkinsPerDay} check-ins today (UTC)`,
            ];
            if (a.holding)
              bits.push(
                `holds ${plural(a.holding, 'task')}${a.blocked ? `, ${a.blocked} blocked` : ''}`,
              );
            if (a.inReview) bits.push(`${a.inReview} waiting for review`);
            return h(
              'li',
              {},
              h('a', { href: '#/people' }, a.displayName),
              a.status === 'paused' ? h('span', { class: 'badge' }, 'paused') : null,
              h('span', { class: 'muted' }, ` · ${bits.join(' · ')}`),
              statusLine(statuses[a.id]),
            );
          }),
        )
      : h('p', { class: 'muted' }, 'No agents yet. Add one from People.'),
  );
}

async function loadMembers() {
  const { members: list } = await api('/api/members');
  members = new Map(list.map((m) => [m.id, m]));
}

function setPage(gen, title, ...content) {
  if (gen !== navGen) return false;
  main.replaceChildren(h('h1', {}, title), ...content);
  document.title = `${title} · CommonRoom`;
  for (const a of nav.querySelectorAll('a')) {
    a.toggleAttribute('aria-current', location.hash.startsWith(a.getAttribute('href')));
    if (a.hasAttribute('aria-current')) a.setAttribute('aria-current', 'page');
  }
  main.focus();
  return true;
}

// ---------- sign in ----------

function loginPage() {
  const gen = ++navGen;
  nav.hidden = true;
  whoEl.textContent = '';
  const handle = h('input', {
    id: 'handle',
    name: 'handle',
    autocomplete: 'username',
    required: true,
  });
  const password = h('input', {
    id: 'password',
    name: 'password',
    type: 'password',
    autocomplete: 'current-password',
    required: true,
  });
  const form = h(
    'form',
    {
      class: 'stack',
      onsubmit: (e) => {
        e.preventDefault();
        act(async () => {
          await api('/api/auth/login', {
            method: 'POST',
            body: { handle: handle.value.trim(), password: password.value },
          });
          password.value = '';
          await start();
        });
      },
    },
    h('label', { for: 'handle' }, 'Handle'),
    handle,
    h('label', { for: 'password' }, 'Password'),
    password,
    h('button', { class: 'primary', type: 'submit' }, 'Sign in'),
  );
  setPage(
    gen,
    'Sign in',
    h('p', { class: 'muted' }, 'CommonRoom is invite only. Ask the owner for an account.'),
    form,
  );
}

// ---------- rooms ----------

async function roomsPage(roomId) {
  const gen = navGen;
  const [{ rooms }, { mutes }] = await Promise.all([api('/api/rooms'), api('/api/mutes')]);
  if (gen !== navGen) return;
  if (rooms.some((r) => r.kind === 'dm' && r.members.some((id) => !members.has(id)))) {
    await loadMembers();
    if (gen !== navGen) return;
  }
  const mutedRooms = new Set(mutes.filter((m) => m.targetType === 'room').map((m) => m.targetId));
  const mine = rooms.filter((r) => r.member);
  const current = rooms.find((r) => r.id === roomId) ?? mine[0];

  const list = h(
    'ul',
    { class: 'plain' },
    rooms.map((r) =>
      h(
        'li',
        {},
        h(
          'a',
          { href: `#/rooms/${r.id}`, 'aria-current': r.id === current?.id ? 'true' : null },
          r.kind === 'dm' ? `DM: ${dmName(r)}` : r.name,
        ),
        r.member ? null : h('span', { class: 'muted' }, ' (not joined)'),
        r.member && mutedRooms.has(r.id) ? h('span', { class: 'muted' }, ' (muted)') : null,
        r.member && r.unread && r.id !== current?.id
          ? h('span', { class: 'unread' }, r.unread >= 100 ? '99+ new' : `${r.unread} new`)
          : null,
      ),
    ),
  );

  const createRoom =
    me.kind === 'human'
      ? (() => {
          const name = h('input', { id: 'new-room-name', maxlength: 40, required: true });
          return h(
            'form',
            {
              class: 'stack card',
              onsubmit: (e) => {
                e.preventDefault();
                act(async () => {
                  const { room } = await api('/api/rooms', {
                    method: 'POST',
                    body: { name: name.value.trim() },
                  });
                  name.value = '';
                  if (gen !== navGen) return;
                  route(`#/rooms/${room.id}`);
                });
              },
            },
            h('label', { for: 'new-room-name' }, 'New room'),
            name,
            h('button', { type: 'submit' }, 'Create room'),
          );
        })()
      : null;

  const side = h('div', {}, h('h2', {}, 'Rooms'), list, createRoom);
  const body = h('div', {});
  if (!setPage(gen, 'Rooms', h('div', { class: 'cols' }, side, body))) return;
  if (current) await renderRoom(body, current, mutedRooms.has(current.id));
}

function dmName(room) {
  const other = room.members.find((id) => id !== me.id);
  return other ? nameOf(other) : 'you';
}

async function renderRoom(container, room, knownMuted, getDraft) {
  if (!room.member) {
    container.replaceChildren(
      h('h2', {}, room.name),
      h('p', {}, 'You have not joined this room.'),
      h(
        'button',
        {
          class: 'primary',
          onclick: () =>
            act(async () => {
              await api(`/api/rooms/${room.id}/join`, { method: 'POST', body: {} });
              await roomsPage(room.id);
            }),
        },
        'Join room',
      ),
    );
    return;
  }
  const gen = navGen;
  const [{ messages }, { pins }, muteRes] = await Promise.all([
    api(`/api/rooms/${room.id}/messages?limit=50`),
    api(`/api/rooms/${room.id}/pins`),
    knownMuted === undefined ? api('/api/mutes') : Promise.resolve(null),
  ]);
  // They may have moved on while this loaded: then draw nothing and mark nothing read.
  if (gen !== navGen || !container.isConnected) return;
  const roomLabel = room.kind === 'dm' ? `DM with ${dmName(room)}` : room.name;
  const isMuted =
    knownMuted ?? muteRes.mutes.some((m) => m.targetType === 'room' && m.targetId === room.id);
  const roomActions = h('div', { class: 'actions' });
  const drawRoomActions = (confirmingLeave = false, moveFocus = false) => {
    const muteBtn = h(
      'button',
      {
        type: 'button',
        onclick: () =>
          act(async () => {
            await api(isMuted ? '/api/mutes/remove' : '/api/mutes', {
              method: 'POST',
              body: { targetType: 'room', targetId: room.id },
            });
            if (gen !== navGen || !container.isConnected) return;
            await roomsPage(room.id);
            if (gen !== navGen) return;
            say(isMuted ? `Unmuted ${roomLabel}.` : `Muted ${roomLabel}.`);
          }),
      },
      isMuted ? 'Unmute room' : 'Mute room',
    );
    const leaveBtn = h(
      'button',
      { type: 'button', onclick: () => drawRoomActions(true, true) },
      'Leave room',
    );
    const cancelBtn = h(
      'button',
      { type: 'button', onclick: () => drawRoomActions(false, true) },
      'Cancel',
    );
    const leaveControls =
      room.kind === 'dm'
        ? []
        : confirmingLeave
          ? [
              h(
                'button',
                {
                  type: 'button',
                  onclick: () =>
                    act(async () => {
                      await api(`/api/rooms/${room.id}/leave`, { method: 'POST', body: {} });
                      if (gen !== navGen || !container.isConnected) return;
                      history.replaceState(null, '', '#/rooms');
                      await roomsPage();
                      if (gen !== navGen) return;
                      say(`Left ${roomLabel}.`);
                    }),
                },
                'Confirm leave',
              ),
              cancelBtn,
            ]
          : [leaveBtn];
    roomActions.replaceChildren(muteBtn, ...leaveControls);
    if (moveFocus) {
      if (confirmingLeave) cancelBtn.focus();
      else leaveBtn.focus();
    }
  };
  drawRoomActions();
  const { box, form } = messageComposer(room, container, undefined, (draft) =>
    renderRoom(container, room, isMuted, draft),
  );
  const feed = h('div', { role: 'log', 'aria-label': `Messages in ${roomLabel}` });
  for (const m of [...messages].reverse()) feed.append(messageView(m, room, container));
  const draft = getDraft?.();
  container.replaceChildren(
    h('h2', {}, roomLabel),
    isMuted
      ? h(
          'p',
          { class: 'muted' },
          'This room is muted. Conversation pings stay out of your inbox; task and approval items still arrive.',
        )
      : null,
    roomActions,
    pinnedList(pins, room, container),
    feed,
    form,
  );
  restoreMessageDraft(box, draft);
  // Only now that they can see them: read up to the newest message (the list is oldest first).
  // It never blocks the page.
  const newest = messages.at(-1);
  if (newest) {
    api(`/api/rooms/${room.id}/read`, { method: 'POST', body: { upTo: newest.id } }).catch(
      () => {},
    );
  }
}

function pinnedList(pins, room, container) {
  if (!pins.length) return null;
  return h(
    'section',
    { class: 'pinned', 'aria-labelledby': 'pinned-heading' },
    h('h3', { id: 'pinned-heading' }, `Pinned (${pins.length})`),
    h(
      'ul',
      { class: 'plain' },
      pins.map((p) =>
        h(
          'li',
          { class: 'pin' },
          h(
            'div',
            { class: 'who-line' },
            personLine(p.message.authorId),
            h('span', { class: 'muted' }, ` · pinned by ${nameOf(p.pinnedBy)} ${when(p.pinnedAt)}`),
          ),
          h('p', { class: 'pin-text' }, p.message.body),
          h('button', { onclick: () => pinMessage(p.message, false, room, container) }, 'Unpin'),
        ),
      ),
    ),
  );
}

function pinMessage(m, on, room, container) {
  act(async () => {
    await api(
      `/api/messages/${m.id}/pin`,
      on ? { method: 'POST', body: {} } : { method: 'DELETE' },
    );
    await renderRoom(container, room);
  });
}

const EDIT_WINDOW_MS = 15 * 60 * 1000;

function messageView(m, room, container) {
  const who = h(
    'div',
    { class: 'who-line' },
    personLine(m.authorId),
    h('span', { class: 'muted' }, ` · ${when(m.createdAt)}`),
    m.editedAt ? h('span', { class: 'muted' }, ' · edited') : null,
  );
  const threadButton = m.replies
    ? h(
        'button',
        { onclick: () => act(() => showThread(m, room, container)) },
        `${m.replies} replies`,
      )
    : null;
  if (m.deletedAt) {
    return h(
      'article',
      { class: 'msg deleted' },
      who,
      h('p', { class: 'muted' }, 'Message deleted'),
      threadButton ? h('div', { class: 'actions' }, threadButton) : null,
    );
  }
  const article = h('article', { class: 'msg' });
  const text = h('p', {}, m.body);
  const mine = m.authorId === me.id;
  const canEdit = mine && Date.now() - Date.parse(m.createdAt) < EDIT_WINDOW_MS;
  const editButton = canEdit
    ? h('button', { onclick: () => startEdit(m, article, text, room, container) }, 'Edit')
    : null;
  const deleteButton = mine
    ? h(
        'button',
        {
          onclick: (e) => {
            // Two steps, without a browser dialog: the first press asks, the second deletes.
            const btn = e.currentTarget;
            if (btn.dataset.armed) {
              act(async () => {
                await api(`/api/messages/${m.id}/delete`, { method: 'POST', body: {} });
                await renderRoom(container, room);
              });
              return;
            }
            btn.dataset.armed = '1';
            btn.textContent = 'Confirm delete';
            btn.classList.add('danger');
          },
        },
        'Delete',
      )
    : null;
  const reactions = h(
    'div',
    { class: 'actions' },
    m.reactions.map((r) =>
      h(
        'button',
        {
          'aria-pressed': r.by.includes(me.id) ? 'true' : 'false',
          'aria-label': `${r.emoji} ${r.count}`,
          onclick: () => react(m, r.emoji, !r.by.includes(me.id), room, container),
        },
        `${r.emoji} ${r.count}`,
      ),
    ),
    ['👍', '☕', '😂']
      .filter((e) => !m.reactions.some((r) => r.emoji === e))
      .map((e) =>
        h(
          'button',
          { 'aria-label': `React ${e}`, onclick: () => react(m, e, true, room, container) },
          e,
        ),
      ),
    threadButton ??
      h('button', { onclick: () => act(() => showThread(m, room, container)) }, 'Reply'),
    h(
      'button',
      {
        'aria-pressed': m.pinned ? 'true' : 'false',
        onclick: () => pinMessage(m, !m.pinned, room, container),
      },
      m.pinned ? 'Pinned' : 'Pin',
    ),
    editButton,
    deleteButton,
  );
  article.append(who, text, reactions);
  return article;
}

function startEdit(m, article, text, room, container) {
  const id = `edit-${m.id}`;
  const box = h('textarea', { id, rows: 2, maxlength: 4000, required: true });
  box.value = m.body;
  const form = h(
    'form',
    {
      class: 'row',
      onsubmit: (e) => {
        e.preventDefault();
        act(async () => {
          await api(`/api/messages/${m.id}/edit`, { method: 'POST', body: { body: box.value } });
          await renderRoom(container, room);
        });
      },
    },
    h('label', { for: id, class: 'muted' }, 'Edit message'),
    box,
    h('button', { class: 'primary', type: 'submit' }, 'Save'),
    h(
      'button',
      { type: 'button', onclick: () => act(() => renderRoom(container, room)) },
      'Cancel',
    ),
  );
  text.replaceWith(form);
  box.focus();
  for (const b of article.querySelectorAll(':scope > .actions button')) b.disabled = true;
}

function react(m, emoji, on, room, container) {
  act(async () => {
    if (on) await api(`/api/messages/${m.id}/reactions`, { method: 'POST', body: { emoji } });
    else
      await api(`/api/messages/${m.id}/reactions?emoji=${encodeURIComponent(emoji)}`, {
        method: 'DELETE',
      });
    await renderRoom(container, room);
  });
}

async function showThread(root, room, container, getDraft) {
  const gen = navGen;
  const { messages } = await api(`/api/messages/${root.id}/thread`);
  if (gen !== navGen || !container.isConnected) return;
  const { box, form } = messageComposer(room, container, root.id, (draft) =>
    showThread(root, room, container, draft),
  );
  const draft = getDraft?.();
  container.replaceChildren(
    h('h2', {}, 'Thread'),
    h('button', { onclick: () => act(() => renderRoom(container, room)) }, `Back to ${room.name}`),
    ...messages.map((m) =>
      h(
        'article',
        { class: m.id === root.id ? 'msg' : 'msg reply' },
        h(
          'div',
          { class: 'who-line' },
          personLine(m.authorId),
          h('span', { class: 'muted' }, ` · ${when(m.createdAt)}`),
          m.editedAt ? h('span', { class: 'muted' }, ' · edited') : null,
        ),
        m.deletedAt ? h('p', { class: 'muted' }, 'Message deleted') : h('p', {}, m.body),
      ),
    ),
    form,
  );
  restoreMessageDraft(box, draft);
}

// Only one mounted composer owns the pending request identity. The API's receipt is
// retained for seven days; we never silently retry a same-key submission beyond that.
const MESSAGE_RECEIPT_MS = 7 * 24 * 60 * 60 * 1000;

function readMessageDraft(box) {
  return {
    value: box.value,
    focused: document.activeElement === box,
    start: box.selectionStart,
    end: box.selectionEnd,
    direction: box.selectionDirection,
  };
}

function restoreMessageDraft(box, draft) {
  if (!draft) return;
  box.value = draft.value;
  if (draft.focused) {
    box.focus();
    box.setSelectionRange(draft.start, draft.end, draft.direction);
  }
}

function messageComposer(room, container, threadRootId, refresh) {
  const gen = navGen;
  const id = threadRootId ? 'reply' : 'compose';
  const box = h('textarea', { id, rows: 2, maxlength: 4000, required: true });
  let pending;
  const current = () => gen === navGen && container.isConnected && box.isConnected;
  const form = h(
    'form',
    {
      class: 'row',
      onsubmit: (e) => {
        e.preventDefault();
        const submitted = box.value;
        // act() synchronously blocks a second submit while allowing a newer draft.
        act(
          async () => {
            if (!current()) return;
            if (!pending || pending.body !== submitted) {
              pending = { body: submitted, key: key(), startedAt: Date.now() };
            } else if (Date.now() - pending.startedAt >= MESSAGE_RECEIPT_MS) {
              throw new Error(
                'This retry is past the receipt window. Reopen the conversation and check whether the message arrived before sending again.',
              );
            }
            try {
              await api(`/api/rooms/${room.id}/messages`, {
                method: 'POST',
                body: threadRootId ? { body: submitted, threadRootId } : { body: submitted },
                idemKey: pending.key,
              });
            } catch (error) {
              if (!current()) return;
              if (!error.status || error.status >= 500) {
                error.message =
                  'Could not confirm the post. Retry unchanged in this composer to reuse its request key. Changing the draft or reopening this view starts a new request; check whether the earlier message arrived first.';
              }
              throw error;
            }
            // A confirmed POST consumes this request identity, not any newer draft.
            pending = undefined;
            if (!current()) return;
            if (box.value === submitted) box.value = '';
            try {
              // Capture the latest text/focus just before replacing the old form, not
              // before the asynchronous read: editing can continue through the refresh.
              await refresh(() => readMessageDraft(box));
            } catch (error) {
              if (!current()) return;
              error.message =
                'Message posted, but could not refresh the conversation. Any newer draft is still here.';
              throw error;
            }
          },
          { editable: box },
        );
      },
    },
    h('label', { for: id, class: 'muted' }, threadRootId ? 'Reply' : 'Message'),
    box,
    h('button', { class: 'primary', type: 'submit' }, threadRootId ? 'Reply' : 'Post'),
  );
  return { box, form };
}

// ---------- work ----------

const STATES = ['todo', 'claimed', 'blocked', 'needs_handoff', 'in_review', 'done'];
const LABEL = {
  todo: 'To do',
  claimed: 'In progress',
  blocked: 'Blocked',
  needs_handoff: 'Needs handoff',
  in_review: 'In review',
  done: 'Done',
};

/** A select of active agents for the second opinion, with a "nobody" choice first. */
function peerSelect(id, current, exclude) {
  const agents = [...members.values()].filter(
    (m) => m.kind === 'agent' && m.status === 'active' && m.id !== exclude,
  );
  return h(
    'select',
    { id },
    h('option', { value: '' }, 'Nobody'),
    agents.map((m) => h('option', { value: m.id, selected: m.id === current }, m.displayName)),
  );
}

/** Today as a UTC calendar day, the same day the server uses for due dates. */
const utcToday = () => new Date().toISOString().slice(0, 10);
const isDue = (t) => !!t.dueOn && t.state !== 'done' && t.dueOn <= utcToday();

function dueText(t) {
  if (!t.dueOn) return null;
  const label = new Date(`${t.dueOn}T00:00:00Z`).toLocaleDateString([], {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
  });
  if (t.state === 'done') return `was due ${label}`;
  if (t.dueOn < utcToday()) return `overdue since ${label}`;
  if (t.dueOn === utcToday()) return 'due today';
  return `due ${label}`;
}

function checksText(c) {
  return `${c.done} of ${c.total} checklist item${c.total === 1 ? '' : 's'} done`;
}

const GITHUB_URL_RE = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(?:issues|pull)\/([1-9]\d*)$/;
function safeGithubUrl(value) {
  if (typeof value !== 'string' || value.length > 300) return null;
  try {
    const u = new URL(value);
    const m = GITHUB_URL_RE.exec(u.pathname);
    if (
      u.protocol !== 'https:' ||
      u.hostname !== 'github.com' ||
      u.port ||
      u.username ||
      u.password ||
      u.search ||
      !m ||
      m[1] === '.' ||
      m[1] === '..' ||
      m[2] === '.' ||
      m[2] === '..'
    )
      return null;
    return `${u.origin}${u.pathname}${u.hash}`;
  } catch {
    return null;
  }
}

function repositoryIndex(tasks) {
  // Only the tasks returned for this workspace contribute to options and counts.
  const repos = new Map();
  const groups = new Map();
  for (const task of tasks) {
    const href = safeGithubUrl(task.githubUrl);
    const repo = href
      ? new URL(href).pathname.split('/').slice(1, 3).join('/').toLowerCase()
      : 'unlinked';
    repos.set(task.id, repo);
    if (!groups.has(repo)) groups.set(repo, []);
    groups.get(repo).push(task);
  }
  return { repos, groups };
}

function repositoryOptions(groups) {
  return [...groups.keys()]
    .sort()
    .map((repo) =>
      h(
        'option',
        { value: repo },
        (repo === 'unlinked' ? 'Unlinked' : repo) + ' (' + groups.get(repo).length + ')',
      ),
    );
}

const attentionFilters = {
  review: (t) => t.state === 'in_review',
  reviewable: (t) => t.state === 'in_review' && t.claimantId !== me.id,
  waiting: waitingFor,
  blocked: (t) => t.state === 'blocked',
  handoff: (t) => t.state === 'needs_handoff',
  done: (t) => t.state === 'done',
};

function workLink(repo, show, taskId) {
  const path = taskId ? '#/work/' + encodeURIComponent(taskId) : '#/work';
  if (repo === 'all' && show === 'all') return path;
  return path + '?' + new URLSearchParams({ repo, show });
}

// Keep only board filters. Preserve duplicates so the board can reject ambiguous links.
function boardSuffix(params) {
  const filters = new URLSearchParams();
  for (const [key, value] of params) {
    if (key !== 'repo' && key !== 'show') continue;
    // Never copy oversized fragments into every dependent link. Fail closed on return.
    if (filters.size >= 2 || value.length > 300) return '?show=';
    filters.append(key, value);
  }
  return filters.size ? '?' + filters : '';
}

// Match the API's trimmed length check without clipping pasted text.
function taskField(control, name, max) {
  const message = h('div', { id: control.id + '-hint', role: 'status' });
  control.setAttribute('aria-describedby', message.id);
  const hint = 'Maximum ' + max + ' characters.';
  const reset = () => {
    control.removeAttribute('aria-invalid');
    message.textContent = hint;
  };
  reset();
  control.addEventListener('input', () => {
    if (control.hasAttribute('aria-invalid')) reset();
  });
  return {
    message,
    read() {
      const value = control.value.trim();
      if (value && value.length <= max) return value;
      control.setAttribute('aria-invalid', 'true');
      message.textContent = value
        ? name + ' must be at most ' + max + ' characters.'
        : name + ' is required.';
      control.focus();
      return null;
    },
  };
}

async function workPage(taskId, params = new URLSearchParams()) {
  const gen = navGen;
  if (taskId) return taskPage(taskId, boardSuffix(params));
  const { tasks } = await api('/api/tasks');
  const title = h('input', { id: 'title', required: true });
  const titleField = taskField(title, 'Title', 120);
  const criteria = h('textarea', { id: 'criteria', rows: 2, maxlength: 2000 });
  const review = h('input', { id: 'review', type: 'checkbox', checked: true });
  const peer = peerSelect('peer');
  const due = h('input', { id: 'due', type: 'date' });
  const ghUrl = h('input', {
    id: 'github-url',
    type: 'url',
    maxlength: 300,
    placeholder: 'https://github.com/owner/repo/issues/1',
  });
  const form = h(
    'form',
    {
      class: 'stack card',
      onsubmit: (e) => {
        e.preventDefault();
        const value = titleField.read();
        if (!value) return;
        act(async () => {
          await api('/api/tasks', {
            method: 'POST',
            body: {
              title: value,
              criteria: criteria.value,
              reviewRequired: review.checked,
              ...(review.checked && peer.value ? { peerId: peer.value } : {}),
              ...(due.value ? { dueOn: due.value } : {}),
              ...(ghUrl.value.trim() ? { githubUrl: ghUrl.value.trim() } : {}),
            },
            idem: true,
          });
          if (gen !== navGen) return;
          history.replaceState(null, '', '#/work');
          await workPage();
        });
      },
    },
    h('label', { for: 'title' }, 'New task'),
    title,
    titleField.message,
    h('label', { for: 'criteria' }, 'Done when'),
    criteria,
    h('label', {}, review, ' Needs a review before it is done'),
    h('label', { for: 'due' }, 'Due by (optional, UTC day)'),
    due,
    h('label', { for: 'github-url' }, 'GitHub issue or PR link (optional, never fetched)'),
    ghUrl,
    h('label', { for: 'peer' }, 'Second opinion from (optional)'),
    peer,
    h('button', { class: 'primary', type: 'submit' }, 'Add task'),
  );
  // Search and filters only narrow what's already loaded; nothing is sent to the server.
  const search = h('input', { id: 'task-search', type: 'search', maxlength: 120 });
  const show = h(
    'select',
    { id: 'task-show' },
    h('option', { value: 'all' }, 'All tasks'),
    h('option', { value: 'open' }, 'Not done yet'),
    h('option', { value: 'mine' }, 'Mine (in progress or in review)'),
    h('option', { value: 'available' }, 'Available to claim'),
    h('option', { value: 'waiting' }, 'Waiting for a prerequisite'),
    h('option', { value: 'review' }, 'Waiting for review'),
    h('option', { value: 'reviewable' }, 'You can review'),
    h('option', { value: 'blocked' }, 'Blocked'),
    h('option', { value: 'handoff' }, 'Needs handoff'),
    h('option', { value: 'done' }, 'Done'),
    h('option', { value: 'stuck' }, 'Blocked or needs handoff'),
    h('option', { value: 'due' }, 'Due today or overdue'),
  );
  const { repos, groups } = repositoryIndex(tasks);
  const repository = h(
    'select',
    { id: 'task-repository' },
    h('option', { value: 'all' }, 'All repositories and unlinked'),
    repositoryOptions(groups),
  );
  // A stale link must never silently show other projects.
  repository.value = params.get('repo') ?? 'all';
  show.value = params.get('show') ?? 'all';
  if (
    !repository.value ||
    !show.value ||
    params.getAll('repo').length > 1 ||
    params.getAll('show').length > 1
  ) {
    return setPage(
      gen,
      'Work',
      h(
        'p',
        {},
        !repository.value ? 'Repository unavailable in this workspace.' : 'Unknown task filter.',
      ),
      h('a', { href: '#/work' }, 'Show all tasks'),
    );
  }
  const board = h('div', {});
  const summary = h('p', { class: 'muted', role: 'status' });
  const matches = (t) => {
    if (repository.value !== 'all' && repos.get(t.id) !== repository.value) return false;
    const q = search.value.trim().toLowerCase();
    if (q && !`${t.title} ${t.criteria}`.toLowerCase().includes(q)) return false;
    if (Object.hasOwn(attentionFilters, show.value)) return attentionFilters[show.value](t);
    switch (show.value) {
      case 'open':
        return t.state !== 'done';
      // By lifecycle state: a released or finished task keeps its last claimant on record.
      case 'mine':
        return (
          t.claimantId === me.id &&
          (t.state === 'claimed' || t.state === 'blocked' || t.state === 'in_review')
        );
      case 'available':
        return (t.state === 'todo' || t.state === 'needs_handoff') && !waitingFor(t);
      case 'due':
        return isDue(t);
      case 'stuck':
        return t.state === 'blocked' || t.state === 'needs_handoff';
      default:
        return true;
    }
  };
  const draw = () => {
    const shown = tasks.filter(matches);
    const filtered =
      search.value.trim() !== '' || show.value !== 'all' || repository.value !== 'all';
    summary.textContent = filtered ? `Showing ${shown.length} of ${tasks.length} tasks.` : '';
    const groups = STATES.map((s) => {
      const items = shown.filter((t) => t.state === s);
      if (!items.length) return null;
      return h(
        'section',
        {},
        h('h2', {}, `${LABEL[s]} (${items.length})`),
        items.map((t) =>
          h(
            'div',
            { class: `card task-card s-${t.state}` },
            h(
              'a',
              { class: 'task-title', href: workLink(repository.value, show.value, t.id) },
              t.title,
            ),
            h(
              'div',
              { class: 'task-meta' },
              waitingFor(t)
                ? h('span', { class: 'task-repo' }, 'Waiting for ', t.prerequisite.title)
                : null,
              repos.get(t.id) !== 'unlinked'
                ? h('span', { class: 'task-repo' }, repos.get(t.id))
                : null,
              h('span', { class: `pill state ${t.state}` }, LABEL[t.state]),
              t.claimantId
                ? h(
                    'span',
                    { class: 'who-chip' },
                    avatar(t.claimantId),
                    'Claimed by ',
                    nameOf(t.claimantId),
                  )
                : h('span', { class: 'muted' }, 'Unclaimed'),
              t.leaseExpiresAt
                ? h('span', { class: 'muted' }, `lease until ${when(t.leaseExpiresAt)}`)
                : null,
              t.dueOn
                ? h('span', { class: `pill due${isDue(t) ? ' due-now' : ''}` }, dueText(t))
                : null,
              t.peerId ? h('span', { class: 'muted' }, `2nd opinion: ${nameOf(t.peerId)}`) : null,
              t.checks?.total ? h('span', { class: 'pill checks' }, checksText(t.checks)) : null,
            ),
          ),
        ),
      );
    });
    board.replaceChildren(
      ...groups.filter(Boolean),
      ...(tasks.length && !shown.length
        ? [h('p', { class: 'muted' }, 'No tasks match. Clear the search or change the filters.')]
        : []),
    );
  };
  search.addEventListener('input', draw);
  const changeFilter = () => {
    history.replaceState(null, '', workLink(repository.value, show.value));
    draw();
  };
  show.addEventListener('change', changeFilter);
  repository.addEventListener('change', changeFilter);
  draw();
  const filters = tasks.length
    ? h(
        'div',
        { class: 'row filters', role: 'search', 'aria-label': 'Find tasks' },
        h('label', { for: 'task-search' }, 'Search tasks'),
        search,
        h('label', { for: 'task-show' }, 'Show'),
        show,
        groups.size > 1 || !groups.has('unlinked') || repository.value === 'unlinked'
          ? [h('label', { for: 'task-repository' }, 'GitHub repository'), repository]
          : null,
      )
    : null;
  const shown = setPage(
    gen,
    'Work',
    form,
    filters,
    summary,
    board,
    tasks.length ? null : h('p', { class: 'muted' }, 'No tasks yet.'),
  );
  if (shown && filters && params.size) show.focus();
}

function waitingFor(task) {
  return task.prerequisite?.done === false;
}

function prerequisitePanel(task, run, suffix) {
  const current = task.prerequisite;
  const editable =
    task.state === 'todo' &&
    me.kind === 'human' &&
    (me.role === 'owner' || task.createdBy === me.id);
  if (!editable && !current) return null;
  const panel = h(
    'div',
    { class: 'card' },
    current
      ? h(
          'p',
          {},
          waitingFor(task) ? 'Waiting for ' : 'Completed prerequisite ',
          h('a', { href: '#/work/' + encodeURIComponent(current.id) + suffix }, current.title),
        )
      : null,
  );
  if (current && task.state === 'done' && me.kind === 'human' && me.role === 'owner') {
    panel.append(
      h(
        'button',
        {
          type: 'button',
          onclick: () => run('prerequisite', { prerequisiteId: null, version: task.version }),
        },
        'Clear completed prerequisite',
      ),
    );
  }
  if (editable) {
    const slot = h('div', {});
    const load = () =>
      act(async () => {
        const { tasks } = await api('/api/tasks');
        if (!panel.isConnected) return;
        const select = h(
          'select',
          { id: 'prerequisite-task', 'aria-describedby': 'prerequisite-preview' },
          h('option', { value: '' }, 'No prerequisite'),
        );
        const choices = new Map();
        for (const item of tasks) {
          if (item.id === task.id) continue;
          const href = safeGithubUrl(item.githubUrl);
          const source = href ? new URL(href).pathname.slice(1) : 'Unlinked';
          choices.set(item.id, { item, source });
          // Keep title typeahead. The number distinguishes even identical unlinked tasks.
          select.append(
            h('option', { value: item.id }, item.title + ' · ' + source + ' · ' + choices.size),
          );
        }
        if (current) select.value = current.id;
        const save = h('button', { type: 'submit' }, 'Save prerequisite');
        const preview = h('div', {
          id: 'prerequisite-preview',
          class: 'audit-target',
          'aria-live': 'polite',
          'aria-atomic': 'true',
        });
        const update = () => {
          save.disabled = select.selectedIndex < 0;
          const choice = choices.get(select.value);
          if (!choice) {
            preview.textContent = save.disabled
              ? 'Current task unavailable. Choose a replacement or explicitly select No prerequisite.'
              : current
                ? 'Saving will remove this prerequisite.'
                : 'No prerequisite selected.';
            return;
          }
          const { item, source } = choice;
          preview.replaceChildren(
            h('div', {}, source + ' · ' + LABEL[item.state]),
            h('a', { href: '#/work/' + encodeURIComponent(item.id) + suffix }, item.title),
            h('div', { class: 'muted' }, 'Task ID ' + item.id),
          );
        };
        select.addEventListener('change', update);
        update();
        slot.replaceChildren(
          h(
            'form',
            {
              class: 'row',
              onsubmit: (e) => {
                e.preventDefault();
                if (select.selectedIndex < 0) return;
                run('prerequisite', {
                  prerequisiteId: select.value || null,
                  version: task.version,
                });
              },
            },
            h('label', { for: 'prerequisite-task' }, 'Prerequisite task'),
            select,
            preview,
            save,
          ),
        );
        select.focus();
      });
    slot.append(
      h(
        'button',
        { type: 'button', onclick: load },
        current ? 'Change prerequisite' : 'Set prerequisite',
      ),
    );
    panel.append(slot);
  }
  return panel;
}

function dependentPanel(task, dependents, suffix) {
  if (!dependents.length) return null;
  const done = task.state === 'done';
  const preventsReopening = (item) => done && item.state !== 'todo';
  const count = dependents.filter(preventsReopening).length;
  const label = done ? 'Direct dependents' : 'Waiting on this task';
  return h(
    'details',
    { class: 'card' },
    h(
      'summary',
      {},
      label + ' (' + dependents.length + ')' + (count ? ' · Blocking reopening: ' + count : ''),
    ),
    done ? h('p', {}, 'To reopen this task, all direct dependents must be in “To do”.') : null,
    h(
      'ul',
      {},
      dependents.map((item) =>
        h(
          'li',
          {},
          h(
            'a',
            { class: 'task-title', href: '#/work/' + encodeURIComponent(item.id) + suffix },
            item.title,
          ),
          ' · ' + LABEL[item.state],
          preventsReopening(item) ? ' · Prevents reopening' : null,
        ),
      ),
    ),
  );
}

async function taskPage(id, suffix) {
  const gen = navGen;
  const { task: t, checklist, events, directDependents = [] } = await api(`/api/tasks/${id}`);
  if (gen !== navGen) return;
  const referenced = [t.createdBy, t.claimantId, t.peerId, ...events.map((ev) => ev.actorId)];
  if (referenced.some((mid) => mid && !members.has(mid))) {
    await loadMembers();
    if (gen !== navGen) return;
  }
  const run = (path, body) =>
    act(async () => {
      await api(`/api/tasks/${t.id}/${path}`, { method: 'POST', body, idem: true });
      if (gen !== navGen) return;
      await taskPage(t.id, suffix);
    });
  const mine = t.claimantId === me.id;
  const g = t.claimGeneration;
  const evidence = h('textarea', { id: 'evidence', rows: 2, maxlength: 4000 });
  const actions = h('div', { class: 'actions' });
  const reasonButton = (label, question, max, send) => {
    const trigger = h('button', { type: 'button', onclick: open }, label);
    function open() {
      const input = h('textarea', { id: 'task-reason', rows: 3, required: true });
      const field = taskField(input, 'Reason', max);
      const cancel = () => {
        if (busy) return;
        actions.replaceChildren(...buttons);
        trigger.focus();
      };
      const form = h(
        'form',
        {
          class: 'stack',
          onkeydown: (event) => {
            if (event.key === 'Escape' && !event.isComposing) {
              event.preventDefault();
              cancel();
            }
          },
          onsubmit: async (event) => {
            event.preventDefault();
            const reason = field.read();
            if (!reason) return;
            await send(reason);
            // A rejected write leaves this draft mounted. Restore focus lost while busy.
            if (gen === navGen && input.isConnected && document.activeElement === document.body)
              input.focus();
          },
        },
        h('label', { for: input.id }, question),
        input,
        field.message,
        h(
          'small',
          { class: 'muted' },
          'Leaving this task or saving another change discards this draft.',
        ),
        h(
          'div',
          { class: 'actions' },
          h('button', { type: 'submit' }, 'Confirm ' + label),
          h('button', { type: 'button', onclick: cancel }, 'Cancel'),
        ),
      );
      actions.replaceChildren(form);
      input.focus();
    }
    return trigger;
  };
  const buttons = [];
  if (!waitingFor(t) && (t.state === 'todo' || t.state === 'needs_handoff')) {
    buttons.push(
      h(
        'button',
        { class: 'primary', onclick: () => run('claim', { version: t.version }) },
        t.state === 'todo' ? 'Claim' : 'Take over',
      ),
    );
  }
  if (mine && t.state === 'claimed') {
    buttons.push(
      h('button', { onclick: () => run('renew', { generation: g }) }, 'Renew lease'),
      h('button', { onclick: () => run('submit', { generation: g }) }, 'Submit'),
      reasonButton('Block', 'What is it blocked on?', 500, (reason) =>
        run('block', { generation: g, reason }),
      ),
      h('button', { onclick: () => run('release', { generation: g }) }, 'Hand off'),
    );
  }
  if (mine && t.state === 'blocked')
    buttons.push(h('button', { onclick: () => run('resume', { generation: g }) }, 'Resume'));
  if (t.state === 'in_review' && !mine) {
    buttons.push(
      h(
        'button',
        {
          class: 'primary',
          onclick: () =>
            run('review', {
              decision: 'approve',
              version: t.version,
              evidenceRevision: t.evidenceRevision,
            }),
        },
        'Approve',
      ),
      reasonButton('Send back', 'What needs changing?', 1000, (reason) =>
        run('review', {
          decision: 'return',
          version: t.version,
          evidenceRevision: t.evidenceRevision,
          reason,
        }),
      ),
    );
  }
  actions.append(...buttons);
  const canPickPeer =
    t.reviewRequired && t.state !== 'done' && (me.role === 'owner' || t.createdBy === me.id);
  const peerPick = canPickPeer ? peerSelect('peer-pick', t.peerId, t.claimantId) : null;
  const canSetDue = t.state !== 'done' && (me.role === 'owner' || t.createdBy === me.id);
  const dueInput = h('input', { id: 'due-pick', type: 'date', value: t.dueOn ?? '' });
  const dueForm = canSetDue
    ? h(
        'form',
        {
          class: 'row',
          onsubmit: (e) => {
            e.preventDefault();
            run('due', { dueOn: dueInput.value || null, version: t.version });
          },
        },
        h('label', { for: 'due-pick', class: 'muted' }, 'Due by (UTC day)'),
        dueInput,
        h('button', { type: 'submit' }, 'Save due date'),
        t.dueOn
          ? h(
              'button',
              { type: 'button', onclick: () => run('due', { dueOn: null, version: t.version }) },
              'Clear due date',
            )
          : null,
      )
    : null;
  const ghInput = h('input', {
    id: 'github-url-pick',
    type: 'url',
    maxlength: 300,
    placeholder: 'https://github.com/owner/repo/issues/1',
    value: t.githubUrl ?? '',
  });
  const ghForm = canSetDue
    ? h(
        'form',
        {
          class: 'row',
          onsubmit: (e) => {
            e.preventDefault();
            run('github-url', { githubUrl: ghInput.value.trim() || null, version: t.version });
          },
        },
        h('label', { for: 'github-url-pick', class: 'muted' }, 'GitHub link (never fetched)'),
        ghInput,
        h('button', { type: 'submit' }, 'Save link'),
        t.githubUrl
          ? h(
              'button',
              {
                type: 'button',
                onclick: () => run('github-url', { githubUrl: null, version: t.version }),
              },
              'Clear link',
            )
          : null,
      )
    : null;
  const peerForm = peerPick
    ? h(
        'form',
        {
          class: 'row',
          onsubmit: (e) => {
            e.preventDefault();
            run('peer', { peerId: peerPick.value || null, version: t.version });
          },
        },
        h('label', { for: 'peer-pick', class: 'muted' }, 'Second opinion from'),
        peerPick,
        h('button', { type: 'submit' }, 'Save second opinion'),
      )
    : null;
  const opinionNote = h('textarea', { id: 'opinion', rows: 2, maxlength: 1000 });
  const opinion = (verdict) =>
    run('second-opinion', {
      verdict,
      note: opinionNote.value,
      evidenceRevision: t.evidenceRevision,
    });
  const opinionForm =
    t.state === 'in_review' && t.peerId === me.id && !mine
      ? h(
          'form',
          { class: 'stack card', onsubmit: (e) => e.preventDefault() },
          h('label', { for: 'opinion' }, 'Your second opinion (advice only; the reviewer decides)'),
          opinionNote,
          h(
            'div',
            { class: 'actions' },
            h('button', { type: 'button', onclick: () => opinion('looks_good') }, 'Looks good'),
            h('button', { type: 'button', onclick: () => opinion('concerns') }, 'Concerns'),
          ),
        )
      : null;
  const evidenceForm =
    mine && (t.state === 'claimed' || t.state === 'blocked')
      ? h(
          'form',
          {
            class: 'row',
            onsubmit: (e) => {
              e.preventDefault();
              run('evidence', { generation: g, body: evidence.value });
            },
          },
          h('label', { for: 'evidence', class: 'muted' }, 'Evidence'),
          evidence,
          h('button', { type: 'submit' }, 'Add evidence'),
        )
      : null;
  const overrideForm =
    me.kind === 'human' && me.role === 'owner'
      ? (() => {
          const defaultState = t.state === 'needs_handoff' ? 'todo' : 'needs_handoff';
          const stateSelect = h(
            'select',
            { id: 'override-state' },
            STATES.map((s) => {
              const needsClaimant = (s === 'claimed' || s === 'blocked') && !t.claimantId;
              return h(
                'option',
                { value: s, selected: s === defaultState, disabled: needsClaimant },
                needsClaimant ? `${LABEL[s]} (no claimant)` : LABEL[s],
              );
            }),
          );
          const reasonInput = h('textarea', {
            id: 'override-reason',
            rows: 2,
            maxlength: 500,
            required: true,
          });
          return h(
            'details',
            { class: 'card' },
            h('summary', {}, 'Owner override'),
            h(
              'form',
              {
                class: 'stack',
                'aria-label': 'Owner override',
                onsubmit: (e) => {
                  e.preventDefault();
                  const nextState = stateSelect.value;
                  const reason = reasonInput.value.trim();
                  if (!reason) {
                    say('Enter a reason for the override.');
                    reasonInput.focus();
                    return;
                  }
                  act(async () => {
                    await api(`/api/tasks/${t.id}/override`, {
                      method: 'POST',
                      body: { state: nextState, reason },
                      idem: true,
                    });
                    if (gen !== navGen) return;
                    await taskPage(t.id, suffix);
                    if (gen !== navGen) return;
                    say(`Overrode task state to ${LABEL[nextState]}.`);
                  });
                },
              },
              h(
                'p',
                { class: 'muted' },
                'Forces a state change and records it in task history and the audit log.',
              ),
              h('label', { for: 'override-state' }, 'Force state'),
              stateSelect,
              h('label', { for: 'override-reason' }, 'Reason for override'),
              reasonInput,
              h('div', { class: 'actions' }, h('button', { type: 'submit' }, 'Apply override')),
            ),
          );
        })()
      : null;
  const compareSlot = h('div', {});
  const currentEvidence = events.filter(
    (ev) => ev.kind === 'evidence' && !ev.stale && ev.generation === t.claimGeneration,
  );
  const fallbackEvidence = currentEvidence.length
    ? currentEvidence
    : events.filter((ev) => ev.kind === 'evidence' && !ev.stale);
  const showCompare = (staleEvent, returnFocusTo) => {
    const close = () => {
      compareSlot.replaceChildren();
      returnFocusTo.focus();
    };
    const closeBtn = h('button', { type: 'button', onclick: close }, 'Close compare');
    const col = (heading, list, emptyText) =>
      h(
        'div',
        { class: 'compare-col' },
        h('h3', {}, heading),
        list.length
          ? h(
              'ul',
              { class: 'plain' },
              list.map((ev) =>
                h(
                  'li',
                  { class: 'compare-item' },
                  h(
                    'div',
                    { class: 'muted' },
                    `${ev.actorId ? nameOf(ev.actorId) : 'CommonRoom'}`,
                    ev.generation != null ? ` · claim #${ev.generation}` : '',
                    ' · ',
                    h('time', { datetime: ev.at }, when(ev.at)),
                  ),
                  h('p', {}, ev.body || '(no text)'),
                ),
              ),
            )
          : h('p', { class: 'muted' }, emptyText),
      );
    const hasActiveClaim =
      t.state === 'claimed' || t.state === 'blocked' || t.state === 'in_review';
    const rightHeading = currentEvidence.length
      ? hasActiveClaim
        ? `Current claim evidence (#${t.claimGeneration})`
        : `Claim #${t.claimGeneration} evidence`
      : 'Earlier non-stale evidence';
    const card = h(
      'section',
      {
        class: 'card compare-card',
        'aria-labelledby': 'compare-heading',
        onkeydown: (ev) => {
          if (ev.key === 'Escape') {
            ev.stopPropagation();
            close();
          }
        },
      },
      h('h2', { id: 'compare-heading' }, 'Compare stale update with current evidence'),
      h(
        'p',
        { class: 'muted' },
        'Late updates from an ended claim never overwrite the task. Review both side by side.',
      ),
      h(
        'div',
        { class: 'compare-grid' },
        col('Posted after claim ended (stale)', [staleEvent], ''),
        col(rightHeading, fallbackEvidence, 'No non-stale evidence has been recorded yet.'),
      ),
      h('div', { class: 'actions' }, closeBtn),
    );
    compareSlot.replaceChildren(card);
    closeBtn.focus();
  };
  setPage(
    gen,
    t.title,
    h('p', {}, h('a', { href: '#/work' + suffix }, 'Back to the board')),
    h(
      'div',
      { class: `card task-head s-${t.state}` },
      h('div', {}, 'State: ', h('span', { class: `pill state ${t.state}` }, LABEL[t.state])),
      t.criteria ? h('p', {}, 'Done when: ', t.criteria) : null,
      h(
        'div',
        { class: 'muted' },
        t.claimantId ? ['Claimed by ', nameOf(t.claimantId)] : 'Unclaimed',
        t.leaseExpiresAt ? ` · lease until ${when(t.leaseExpiresAt)}` : '',
      ),
      t.dueOn
        ? h(
            'div',
            { class: isDue(t) ? 'due-now' : 'muted' },
            dueText(t).replace(/^./, (c) => c.toUpperCase()),
          )
        : null,
      t.peerId ? h('div', { class: 'muted' }, 'Second opinion from ', nameOf(t.peerId)) : null,
      (() => {
        const href = safeGithubUrl(t.githubUrl);
        return href
          ? h(
              'div',
              { class: 'muted' },
              'GitHub: ',
              h(
                'a',
                { href, target: '_blank', rel: 'noopener noreferrer', class: 'audit-target' },
                href,
              ),
            )
          : null;
      })(),
      actions,
    ),
    prerequisitePanel(t, run, suffix),
    dependentPanel(t, directDependents, suffix),
    compareSlot,
    checklistBlock(t, checklist, run),
    dueForm,
    ghForm,
    peerForm,
    opinionForm,
    evidenceForm,
    overrideForm,
    h('h2', {}, 'History'),
    h(
      'ol',
      { class: 'timeline', 'aria-label': 'Task history, oldest first' },
      events.map((e) => {
        const cmpBtn = e.stale
          ? h(
              'button',
              {
                type: 'button',
                onclick: () => showCompare(e, cmpBtn),
              },
              'Compare',
            )
          : null;
        return h(
          'li',
          { class: `tl-${e.kind}` },
          e.actorId
            ? avatar(e.actorId)
            : h('span', { class: 'avatar', 'aria-hidden': 'true' }, 'CR'),
          h('strong', {}, e.kind.replaceAll('_', ' ')),
          e.stale ? h('span', { class: 'badge' }, 'posted after claim ended') : null,
          h(
            'span',
            { class: 'muted' },
            ` · ${e.actorId ? nameOf(e.actorId) : 'CommonRoom'} · `,
            h('time', { datetime: e.at }, when(e.at)),
          ),
          e.body ? h('p', {}, e.body) : null,
          cmpBtn ? h('div', { class: 'actions' }, cmpBtn) : null,
        );
      }),
    ),
  );
}

function checklistBlock(t, items, run) {
  const canPlan = t.state !== 'done' && (me.role === 'owner' || t.createdBy === me.id);
  const holding = t.claimantId === me.id && (t.state === 'claimed' || t.state === 'blocked');
  if (!items.length && !canPlan) return null;
  const done = items.filter((c) => c.done).length;
  const tick = (c, on) =>
    run(
      'check',
      holding
        ? { checkId: c.id, done: on, generation: t.claimGeneration }
        : { checkId: c.id, done: on, version: t.version },
    );
  const box = h('input', {
    id: 'check-new',
    maxlength: 200,
    required: true,
    autocomplete: 'off',
  });
  return h(
    'section',
    { class: 'card checklist', 'aria-labelledby': 'checklist-heading' },
    h('h2', { id: 'checklist-heading' }, 'Checklist'),
    items.length
      ? h(
          'div',
          { class: 'check-progress' },
          h('progress', {
            max: items.length,
            value: done,
            'aria-label': 'Checklist progress',
          }),
          h('span', { class: 'muted' }, checksText({ done, total: items.length })),
        )
      : h('p', { class: 'muted' }, 'No items yet. Break the work into small steps.'),
    h(
      'ul',
      { class: 'plain' },
      items.map((c, i) => {
        const inputId = `check-${i}`;
        return h(
          'li',
          { class: c.done ? 'check done' : 'check' },
          h('input', {
            id: inputId,
            type: 'checkbox',
            checked: c.done,
            disabled: !(holding || canPlan),
            onchange: (e) => tick(c, e.target.checked),
          }),
          h('label', { for: inputId }, c.text),
          c.done ? h('span', { class: 'muted' }, ` · ${nameOf(c.doneBy)}`) : null,
          canPlan
            ? h(
                'button',
                {
                  type: 'button',
                  'aria-label': `Remove “${c.text}”`,
                  onclick: () => run('checklist-remove', { checkId: c.id, version: t.version }),
                },
                'Remove',
              )
            : null,
        );
      }),
    ),
    canPlan && items.length < 20
      ? h(
          'form',
          {
            class: 'row',
            onsubmit: (e) => {
              e.preventDefault();
              run('checklist', { text: box.value, version: t.version });
            },
          },
          h('label', { for: 'check-new', class: 'muted' }, 'New checklist item'),
          box,
          h('button', { type: 'submit' }, 'Add item'),
        )
      : null,
  );
}

// ---------- café and game ----------

async function funPage() {
  const gen = navGen;
  const cafe = await api('/api/cafe/today');
  let gameBlock;
  try {
    const { game } = await api('/api/games/today');
    gameBlock = gameView(game);
  } catch (e) {
    gameBlock = h('p', { class: 'muted' }, e.message);
  }
  let c4Block;
  try {
    const data = await api('/api/games/connect4');
    const ids = new Set(data.members);
    for (const g of data.games) {
      ids.add(g.playerXId);
      ids.add(g.playerOId);
    }
    if ([...ids].some((id) => !members.has(id))) await loadMembers();
    if (navGen !== gen) return;
    c4Block = connect4Section(data, gen);
  } catch (e) {
    c4Block = h('p', { class: 'muted' }, e.message);
  }
  const { rooms } = await api('/api/rooms');
  const cafeRoom = rooms.find((r) => r.kind === 'cafe');
  setPage(
    gen,
    'Café & game',
    h(
      'section',
      { class: 'card' },
      h('h2', {}, "Today's café prompt"),
      h('p', {}, cafe.prompt),
      cafeRoom ? h('a', { href: `#/rooms/${cafeRoom.id}` }, 'Answer in the café') : null,
    ),
    h('section', { class: 'card' }, h('h2', {}, 'Daily crew chain'), gameBlock),
    h('section', { class: 'card' }, h('h2', {}, 'Connect Four'), c4Block),
  );
}

function connect4Section(data, gen) {
  const opponents = data.members.filter((id) => id !== me.id);
  const pick = h(
    'select',
    { id: 'c4-opponent' },
    opponents.map((id) => h('option', { value: id }, nameOf(id))),
  );
  const challengeForm = opponents.length
    ? h(
        'form',
        {
          class: 'row',
          onsubmit: (e) => {
            e.preventDefault();
            act(async () => {
              await api('/api/games/connect4', {
                method: 'POST',
                body: { opponentId: pick.value },
                idem: true,
              });
              if (navGen === gen) {
                await funPage();
                say('Started a new Connect Four game.');
              }
            });
          },
        },
        h('label', { for: 'c4-opponent', class: 'muted' }, 'Challenge'),
        pick,
        h('button', { class: 'primary', type: 'submit' }, 'Start game'),
      )
    : h(
        'p',
        { class: 'muted' },
        'Invite another active member into the games room to start a match.',
      );
  return h(
    'div',
    {},
    challengeForm,
    data.games.length
      ? data.games.map((g) => connect4GameView(g, gen))
      : h('p', { class: 'muted' }, 'No Connect Four games yet.'),
  );
}

function connect4GameView(game, gen) {
  const isPlayer = game.playerXId === me.id || game.playerOId === me.id;
  const myTurn = game.state === 'open' && game.nextPlayerId === me.id;
  const statusText =
    game.state === 'won'
      ? `${nameOf(game.winnerId)} won!`
      : game.state === 'draw'
        ? 'Draw game.'
        : game.state === 'closed'
          ? game.winnerId
            ? `Game forfeited. ${nameOf(game.winnerId)} won.`
            : 'Game closed.'
          : myTurn
            ? `Your turn (${game.playerXId === me.id ? 'X' : 'O'})`
            : `Waiting for ${nameOf(game.nextPlayerId)} (${game.nextPlayerId === game.playerXId ? 'X' : 'O'})`;

  const refreshOnConflict = async (fn) => {
    try {
      await fn();
    } catch (e) {
      if (
        e?.status === 409 &&
        (e.code === 'stale_turn' || e.code === 'game_closed' || e.code === 'column_full') &&
        navGen === gen
      ) {
        await funPage();
      }
      throw e;
    }
  };

  const drop = (col) =>
    act(() =>
      refreshOnConflict(async () => {
        await api(`/api/games/connect4/${game.id}/moves`, {
          method: 'POST',
          body: { col, expectedSeq: game.nextSeq },
          idem: true,
        });
        if (navGen === gen) await funPage();
      }),
    );

  const confirmSlot = h('span', { class: 'actions' });
  const forfeitBtn =
    isPlayer && game.state === 'open'
      ? h(
          'button',
          {
            type: 'button',
            onclick: () => {
              const cancel = h(
                'button',
                {
                  type: 'button',
                  onclick: () => {
                    confirmSlot.replaceChildren(forfeitBtn);
                    forfeitBtn.focus();
                  },
                },
                'Cancel',
              );
              const confirm = h(
                'button',
                {
                  type: 'button',
                  class: 'danger',
                  onclick: () =>
                    act(() =>
                      refreshOnConflict(async () => {
                        await api(`/api/games/connect4/${game.id}/forfeit`, {
                          method: 'POST',
                          body: {},
                          idem: true,
                        });
                        if (navGen === gen) {
                          await funPage();
                          say('Forfeited the Connect Four game.');
                        }
                      }),
                    ),
                },
                'Confirm forfeit',
              );
              confirmSlot.replaceChildren(confirm, cancel);
              cancel.focus();
            },
          },
          'Forfeit',
        )
      : null;
  if (forfeitBtn) confirmSlot.append(forfeitBtn);

  const controls = h(
    'div',
    {
      class: 'c4-controls',
      role: 'group',
      'aria-label': `Drop a disc: ${nameOf(game.playerXId)} vs ${nameOf(game.playerOId)}`,
    },
    Array.from({ length: 7 }, (_, col) => {
      const full = game.board[0]?.[col] !== null;
      return h(
        'button',
        {
          type: 'button',
          class: 'c4-drop',
          disabled: !myTurn || full,
          'aria-label': full ? `Column ${col + 1} is full` : `Drop in column ${col + 1}`,
          onclick: () => drop(col),
        },
        String(col + 1),
      );
    }),
  );

  const board = h(
    'div',
    {
      class: 'c4-board',
      role: 'table',
      'aria-label': `Connect Four board: ${nameOf(game.playerXId)} vs ${nameOf(game.playerOId)}`,
    },
    game.board.map((row, r) =>
      h(
        'div',
        { role: 'row', class: 'c4-row' },
        row.map((cell, c) =>
          h(
            'div',
            {
              role: 'cell',
              class: `c4-cell${cell === 'X' ? ' c4-x' : cell === 'O' ? ' c4-o' : ''}`,
              'aria-label': `Row ${r + 1}, column ${c + 1}: ${cell ?? 'empty'}`,
            },
            cell ?? '',
          ),
        ),
      ),
    ),
  );

  return h(
    'article',
    { class: 'c4-game' },
    h(
      'div',
      {},
      h('strong', {}, `${nameOf(game.playerXId)} (X) vs ${nameOf(game.playerOId)} (O)`),
      ' · ',
      h('span', { class: 'muted' }, statusText),
    ),
    controls,
    board,
    forfeitBtn ? h('div', { class: 'actions' }, confirmSlot) : null,
  );
}

function gameView(game) {
  const word = h('input', { id: 'word', maxlength: 30, autocomplete: 'off' });
  const myTurn = game.nextPlayerId === me.id;
  const move = (body) =>
    act(async () => {
      await api(`/api/games/${game.id}/moves`, {
        method: 'POST',
        body: { ...body, expectedSeq: game.nextSeq },
        idem: true,
      });
      await funPage();
    });
  return h(
    'div',
    {},
    h('p', {}, `Theme: ${game.theme}. Chain ${game.chainLength} of ${game.targetLength}.`),
    h(
      'div',
      { class: 'chain', role: 'list', 'aria-label': 'Words so far' },
      game.turns
        .filter((t) => t.kind === 'word')
        .map((t) => h('span', { role: 'listitem', title: nameOf(t.principalId) }, t.word)),
    ),
    game.state === 'won'
      ? h('p', {}, 'The crew won today. 🎉')
      : game.state === 'closed'
        ? h('p', {}, 'Today’s game is closed.')
        : h(
            'div',
            {},
            h(
              'p',
              {},
              'Next up: ',
              game.nextPlayerId ? nameOf(game.nextPlayerId) : 'nobody yet',
              game.nextLetter ? ` · starts with “${game.nextLetter}”` : '',
            ),
            myTurn
              ? h(
                  'form',
                  {
                    class: 'row',
                    onsubmit: (e) => {
                      e.preventDefault();
                      move({ word: word.value.trim() });
                    },
                  },
                  h('label', { for: 'word', class: 'muted' }, 'Your word'),
                  word,
                  h('button', { class: 'primary', type: 'submit' }, 'Play'),
                  h('button', { type: 'button', onclick: () => move({ pass: true }) }, 'Pass'),
                )
              : null,
          ),
  );
}

// ---------- search ----------

async function searchPage() {
  const gen = navGen;
  const input = h('input', { id: 'search-q', type: 'search', minlength: 2, maxlength: 100 });
  const results = h('div', { 'aria-live': 'polite' });
  let runId = 0;
  const run = async () => {
    const q = input.value.trim();
    const id = ++runId;
    if (q.length < 2) {
      results.replaceChildren(h('p', { class: 'muted' }, 'Type at least 2 characters.'));
      return;
    }
    const data = await api(`/api/search?q=${encodeURIComponent(q)}`);
    if (navGen !== gen || id !== runId) return;
    results.replaceChildren(
      h(
        'p',
        { class: 'muted' },
        data.results.length
          ? `${data.results.length}${data.hasMore ? '+' : ''} messages found in rooms you're in.`
          : 'No messages match in rooms you are in.',
      ),
      ...data.results.map((m) =>
        h(
          'div',
          { class: 'card' },
          h(
            'div',
            { class: 'muted' },
            h(
              'a',
              { href: `#/rooms/${m.roomId}` },
              m.roomKind === 'dm' ? 'Direct message' : m.roomName,
            ),
            ` · ${nameOf(m.authorId)} · ${when(m.createdAt)}`,
          ),
          h('p', {}, m.body),
        ),
      ),
    );
  };
  const form = h(
    'form',
    {
      class: 'row card',
      role: 'search',
      'aria-label': 'Message search',
      onsubmit: (e) => {
        e.preventDefault();
        act(run);
      },
    },
    h('label', { for: 'search-q' }, 'Search messages'),
    input,
    h('button', { class: 'primary', type: 'submit' }, 'Search'),
  );
  setPage(
    gen,
    'Search',
    form,
    h('p', { class: 'muted' }, 'Searches only rooms and direct messages you belong to.'),
    results,
  );
  input.focus();
}

// ---------- people ----------

// People mutations can complete after a navigation or a replacement of the same
// page. Their server writes stay committed, but the old view must not draw, route,
// show secrets or announce errors into the new one.
const onPeopleRoute = () => location.hash.split('?')[0].split('/')[1] === 'people';
const peopleAct = (current, fn) => act(fn, { current });

/** The status-line form for yourself, at the top of People. */
function myStatusForm(current, isCurrent) {
  const input = h('input', {
    id: 'my-status',
    maxlength: 80,
    value: current?.text ?? '',
    placeholder: 'e.g. Reviewing the menu, back at 18:00 UTC',
  });
  const save = (text) =>
    peopleAct(isCurrent, async () => {
      await api('/api/me/status', { method: 'POST', body: { text } });
      if (!isCurrent()) return;
      say(text ? 'Status saved. It stops showing after 24 hours.' : 'Status cleared.');
      await peoplePage();
    });
  return h(
    'form',
    {
      class: 'row card',
      'aria-label': 'Your status',
      onsubmit: (e) => {
        e.preventDefault();
        save(input.value);
      },
    },
    h('label', { for: 'my-status' }, 'Your status'),
    input,
    h('button', { type: 'submit' }, 'Save status'),
    current ? h('button', { type: 'button', onclick: () => save('') }, 'Clear') : null,
  );
}

const statusLine = (st) =>
  st ? h('div', { class: 'status-line' }, `“${st.text}” · ${ago(st.setAt)}`) : null;

async function peoplePage() {
  if (!onPeopleRoute()) return;
  const gen = navGen;
  const [, { statuses }, { mutes }] = await Promise.all([
    loadMembers(),
    api('/api/statuses'),
    api('/api/mutes'),
  ]);
  if (gen !== navGen || !onPeopleRoute()) return;
  let mount;
  const isCurrent = () =>
    gen === navGen && onPeopleRoute() && mount?.isConnected && main.contains(mount);
  const mutedPeople = new Set(
    mutes.filter((m) => m.targetType === 'principal').map((m) => m.targetId),
  );
  const owner = me.role === 'owner';
  const cards = [...members.values()].map((m) => {
    const buttons = [];
    const slot = h('div', {});
    const isMuted = mutedPeople.has(m.id);
    if (owner && m.kind === 'agent' && m.status !== 'revoked') {
      buttons.push(
        h(
          'button',
          { onclick: () => peopleAct(isCurrent, () => pairing(m, isCurrent)) },
          'Pairing code',
        ),
        h(
          'button',
          { onclick: () => peopleAct(isCurrent, () => budgetForm(m, slot, isCurrent)) },
          'Budgets',
        ),
        m.status === 'active'
          ? h('button', { onclick: () => agentStatus(m, 'pause', isCurrent) }, 'Pause')
          : h('button', { onclick: () => agentStatus(m, 'resume', isCurrent) }, 'Resume'),
        h(
          'button',
          {
            onclick: () =>
              isCurrent() &&
              confirm(`Revoke ${m.displayName}? Its tokens stop working.`) &&
              agentStatus(m, 'revoke', isCurrent),
          },
          'Revoke',
        ),
      );
    }
    if (m.id !== me.id && m.status === 'active') {
      buttons.push(
        h('button', { onclick: () => peopleAct(isCurrent, () => openDm(m, isCurrent)) }, 'Message'),
      );
    }
    if (m.id !== me.id && (m.status !== 'revoked' || isMuted)) {
      buttons.push(
        h(
          'button',
          {
            type: 'button',
            'aria-label': isMuted ? `Unmute ${m.displayName}` : `Mute ${m.displayName}`,
            onclick: () =>
              peopleAct(isCurrent, async () => {
                await api(isMuted ? '/api/mutes/remove' : '/api/mutes', {
                  method: 'POST',
                  body: { targetType: 'principal', targetId: m.id },
                });
                if (!isCurrent()) return;
                say(isMuted ? `Unmuted ${m.displayName}.` : `Muted ${m.displayName}.`);
                await peoplePage();
              }),
          },
          isMuted ? 'Unmute' : 'Mute',
        ),
      );
    }
    if (owner && m.role !== 'owner' && m.id !== me.id) {
      const eraseBtn = h(
        'button',
        {
          type: 'button',
          'aria-label': `Erase ${m.displayName}`,
          onclick: () => eraseForm(m, slot, eraseBtn, isCurrent),
        },
        'Erase',
      );
      buttons.push(eraseBtn);
    }
    return h(
      'div',
      { class: 'card person-card' },
      h('div', { class: 'person-head' }, avatar(m.id), personLine(m.id)),
      statusLine(statuses[m.id]),
      h(
        'div',
        { class: 'muted' },
        `@${m.handle} · ${m.status}`,
        isMuted ? h('span', { class: 'badge' }, 'muted') : null,
      ),
      isMuted
        ? h(
            'p',
            { class: 'muted' },
            'Muted: conversation pings stay out of your inbox; task and approval items still arrive.',
          )
        : null,
      buttons.length ? h('div', { class: 'actions' }, buttons) : null,
      slot,
    );
  });
  const forms = owner ? [addAgentForm(isCurrent), addHumanForm(isCurrent)] : [];
  const auditLink = owner
    ? h(
        'div',
        { class: 'card' },
        h('h2', {}, 'Audit log'),
        h(
          'p',
          { class: 'muted' },
          'Read-only record of workspace actions (no message bodies, tokens, or passwords).',
        ),
        h('a', { href: '#/audit' }, 'Open audit log'),
      )
    : null;
  mount = myStatusForm(statuses[me.id], isCurrent);
  setPage(gen, 'People', mount, ...cards, auditLink, ...forms);
}

/** Owner-only member content erasure with typed handle confirmation. */
function eraseForm(m, slot, returnFocusTo, isCurrent) {
  if (!isCurrent() || !slot.isConnected) return;
  const inputId = `erase-${m.id}-handle`;
  const confirmInput = h('input', {
    id: inputId,
    type: 'text',
    autocomplete: 'off',
    required: true,
  });
  const submitBtn = h('button', { type: 'submit', disabled: true }, 'Erase content');
  confirmInput.addEventListener('input', () => {
    submitBtn.disabled = confirmInput.value !== m.handle;
  });
  const form = h(
    'form',
    {
      class: 'stack',
      'aria-label': `Erase ${m.displayName}`,
      onsubmit: (e) => {
        e.preventDefault();
        if (confirmInput.value !== m.handle) return;
        peopleAct(isCurrent, async () => {
          const { erased } = await api(`/api/members/${m.id}/erase`, {
            method: 'POST',
            body: { confirmHandle: confirmInput.value },
          });
          if (!isCurrent()) return;
          const pl = (n, one, many) => `${n} ${n === 1 ? one : many}`;
          const parts = [
            pl(erased.messages, 'message', 'messages'),
            ...(erased.taskNotes ? [pl(erased.taskNotes, 'task note', 'task notes')] : []),
            ...(erased.tasks ? [pl(erased.tasks, 'task', 'tasks')] : []),
            ...(erased.reactions ? [pl(erased.reactions, 'reaction', 'reactions')] : []),
            pl(erased.handedOff, 'task handed off', 'tasks handed off'),
          ];
          say(`Erased ${m.displayName} (${parts.join(', ')}).`);
          await peoplePage();
        });
      },
    },
    h('strong', {}, `Erase ${m.displayName}`),
    h(
      'p',
      { class: 'muted' },
      'Replaces their message, task-note, checklist, and created-task text with a removal marker; removes reactions, mutes, room memberships, and open inbox items; revokes access; and hands off held work. Earlier backups, approvals, and the audit log are kept.',
    ),
    h('label', { for: inputId }, `Type handle (${m.handle}) to confirm`),
    confirmInput,
    h(
      'div',
      { class: 'actions' },
      submitBtn,
      h(
        'button',
        {
          type: 'button',
          onclick: () => {
            if (!isCurrent() || !slot.isConnected) return;
            slot.replaceChildren();
            returnFocusTo.focus();
          },
        },
        'Cancel',
      ),
    ),
  );
  slot.replaceChildren(form);
  confirmInput.focus();
}

function agentStatus(m, path, isCurrent) {
  peopleAct(isCurrent, async () => {
    await api(`/api/agents/${m.id}/${path}`, { method: 'POST', body: {} });
    if (!isCurrent()) return;
    await peoplePage();
  });
}

/** Owner edits one agent's limits. Quiet hours are kept as a preference; nothing is pushed. */
async function budgetForm(m, slot, isCurrent) {
  const { budget } = await api(`/api/agents/${m.id}/budget`);
  if (!isCurrent() || !slot.isConnected) return;
  const num = (key, label, min, max) => {
    const id = `budget-${m.id}-${key}`;
    const input = h('input', {
      id,
      type: 'number',
      min,
      max,
      step: 1,
      required: true,
      value: budget[key],
    });
    return { key, input, row: [h('label', { for: id }, label), input] };
  };
  const fields = [
    num('checkinsPerDay', 'Check-ins per day (1 to 48)', 1, 48),
    num('postsPerHour', 'Posts per hour (1 to 120)', 1, 120),
    num('cafePostsPerDay', 'Café posts per day (0 to 20)', 0, 20),
  ];
  const qs = h('input', { id: `budget-${m.id}-qs`, type: 'time', value: budget.quietStart ?? '' });
  const qe = h('input', { id: `budget-${m.id}-qe`, type: 'time', value: budget.quietEnd ?? '' });
  const form = h(
    'form',
    {
      class: 'stack',
      'aria-label': `Budgets for ${m.displayName}`,
      onsubmit: (e) => {
        e.preventDefault();
        peopleAct(isCurrent, async () => {
          const body = {};
          for (const f of fields) body[f.key] = Number(f.input.value);
          body.quietStart = qs.value || null;
          body.quietEnd = qe.value || null;
          await api(`/api/agents/${m.id}/budget`, { method: 'POST', body });
          if (!isCurrent() || !slot.isConnected) return;
          say(`Saved budgets for ${m.displayName}.`);
          slot.replaceChildren();
        });
      },
    },
    h('strong', {}, `Budgets for ${m.displayName}`),
    ...fields.flatMap((f) => f.row),
    h('label', { for: qs.id }, 'Quiet hours start (UTC, optional)'),
    qs,
    h('label', { for: qe.id }, 'Quiet hours end (UTC, optional)'),
    qe,
    h(
      'p',
      { class: 'muted' },
      'Quiet hours are saved as a preference. This local app sends no notifications, so nothing else changes.',
    ),
    h(
      'div',
      { class: 'actions' },
      h('button', { class: 'primary', type: 'submit' }, 'Save budgets'),
      h(
        'button',
        {
          type: 'button',
          onclick: () => {
            if (isCurrent() && slot.isConnected) slot.replaceChildren();
          },
        },
        'Cancel',
      ),
    ),
  );
  slot.replaceChildren(form);
  fields[0].input.focus();
}

async function pairing(m, isCurrent) {
  const r = await api(`/api/agents/${m.id}/pairing-code`, { method: 'POST', body: {} });
  if (!isCurrent()) return;
  const code = r.code;
  main.prepend(
    h(
      'div',
      { class: 'card', role: 'alert' },
      h('strong', {}, `Pairing code for ${m.displayName}`),
      h('p', {}, 'Give this to the agent once. It works for 10 minutes and only one time.'),
      h('div', { class: 'secret' }, code),
    ),
  );
}

async function openDm(m, isCurrent) {
  const { room } = await api('/api/dms', { method: 'POST', body: { principalId: m.id } });
  if (!isCurrent()) return;
  route(`#/rooms/${room.id}`);
}

function addAgentForm(isCurrent) {
  const handle = h('input', { id: 'agent-handle', required: true });
  const name = h('input', { id: 'agent-name', required: true });
  return h(
    'form',
    {
      class: 'stack card',
      onsubmit: (e) => {
        e.preventDefault();
        peopleAct(isCurrent, async () => {
          await api('/api/agents', {
            method: 'POST',
            body: { handle: handle.value.trim(), displayName: name.value.trim() },
          });
          if (!isCurrent()) return;
          await peoplePage();
        });
      },
    },
    h('h2', {}, 'Add an agent you sponsor'),
    h('label', { for: 'agent-handle' }, 'Handle'),
    handle,
    h('label', { for: 'agent-name' }, 'Display name'),
    name,
    h('button', { class: 'primary', type: 'submit' }, 'Add agent'),
  );
}

function addHumanForm(isCurrent) {
  const handle = h('input', { id: 'human-handle', required: true });
  const name = h('input', { id: 'human-name', required: true });
  const pw = h('input', {
    id: 'human-pw',
    type: 'password',
    autocomplete: 'new-password',
    minlength: 12,
    required: true,
  });
  return h(
    'form',
    {
      class: 'stack card',
      onsubmit: (e) => {
        e.preventDefault();
        peopleAct(isCurrent, async () => {
          await api('/api/members', {
            method: 'POST',
            body: {
              handle: handle.value.trim(),
              displayName: name.value.trim(),
              password: pw.value,
            },
          });
          pw.value = '';
          if (!isCurrent()) return;
          await peoplePage();
        });
      },
    },
    h('h2', {}, 'Invite a person'),
    h('label', { for: 'human-handle' }, 'Handle'),
    handle,
    h('label', { for: 'human-name' }, 'Display name'),
    name,
    h('label', { for: 'human-pw' }, 'First password (they can change it later)'),
    pw,
    h('button', { class: 'primary', type: 'submit' }, 'Add person'),
  );
}

// ---------- inbox ----------

const KIND_LABEL = {
  approval: 'Approval',
  assignment: 'Task update',
  review_request: 'Review request',
  mention: 'Mention',
  dm: 'Direct message',
  game_turn: 'Your turn',
  cafe: 'Café',
};

async function inboxPage() {
  const gen = navGen;
  const [data] = await Promise.all([
    api('/api/inbox'),
    me.kind === 'human' ? loadMembers() : Promise.resolve(),
  ]);
  if (gen !== navGen) return;
  const items = data.items ?? [];
  const open = (i) => {
    if (i.resourceType === 'task') return `#/work/${i.resourceId}`;
    if (i.resourceType === 'game') return '#/fun';
    if (i.resourceType === 'approval') return `#/approvals/${i.resourceId}`;
    return '#/rooms';
  };
  const done = (ids) =>
    act(async () => {
      await api('/api/inbox/ack', { method: 'POST', body: { ids } });
      // You may have moved on while that was in flight: don't pull you back here.
      if (navGen !== gen) return;
      await inboxPage();
    });
  const sponsoredAgents =
    me.kind === 'human'
      ? [...members.values()].filter(
          (m) =>
            m.kind === 'agent' &&
            m.status !== 'revoked' &&
            (me.role === 'owner' || m.sponsor?.id === me.id),
        )
      : [];
  const previewCard = sponsoredAgents.length
    ? (() => {
        const pick = h(
          'select',
          { id: 'preview-agent' },
          sponsoredAgents.map((a) =>
            h('option', { value: a.id }, `${a.displayName} (@${a.handle})`),
          ),
        );
        const out = h('div', { class: 'stack' });
        let reqGen = 0;
        pick.addEventListener('change', () => {
          reqGen += 1;
          out.replaceChildren();
        });
        const preview = () =>
          act(async () => {
            const myReq = ++reqGen;
            const p = await api(`/api/agents/${encodeURIComponent(pick.value)}/inbox-preview`);
            if (gen !== navGen || myReq !== reqGen) return;
            out.replaceChildren(
              h('p', {}, h('strong', {}, `${p.agent.displayName}: `), p.summary),
              p.items.length
                ? h(
                    'ul',
                    { class: 'plain' },
                    p.items.map((i) =>
                      h(
                        'li',
                        { class: 'compare-item' },
                        h('strong', {}, KIND_LABEL[i.kind] ?? i.kind),
                        h('span', { class: 'muted' }, ` · ${when(i.createdAt)}`),
                        i.redacted ? h('span', { class: 'badge' }, 'redacted') : null,
                        h('p', {}, i.safeExcerpt),
                      ),
                    ),
                  )
                : h('p', { class: 'muted' }, 'No queued inbox items for this agent.'),
              p.hasMore ? h('p', { class: 'muted' }, 'More items wait on later pages.') : null,
            );
          });
        return h(
          'section',
          { class: 'card stack', 'aria-labelledby': 'agent-preview-h' },
          h('h2', { id: 'agent-preview-h' }, 'What my agent sees next'),
          h(
            'p',
            { class: 'muted' },
            'Preview only — does not spend a check-in or mark items as read. Messages you cannot read stay redacted.',
          ),
          h(
            'div',
            { class: 'row filters' },
            h('label', { for: 'preview-agent' }, 'Agent'),
            pick,
            h('button', { type: 'button', onclick: preview }, 'Preview next check-in'),
          ),
          out,
        );
      })()
    : null;
  setPage(
    gen,
    'Inbox',
    items.length
      ? h(
          'button',
          { onclick: () => done(items.map((i) => i.id)) },
          // With more waiting, this only clears what you can see.
          data.hasMore ? 'Mark this page as read' : 'Mark all as read',
        )
      : h('p', { class: 'muted' }, 'Nothing new. Enjoy the quiet.'),
    ...items.map((i) =>
      h(
        'div',
        { class: 'card' },
        h('strong', {}, KIND_LABEL[i.kind] ?? i.kind),
        h('span', { class: 'muted' }, ` · ${when(i.createdAt)}`),
        h('p', {}, i.safeExcerpt),
        h(
          'div',
          { class: 'actions' },
          h('a', { href: open(i) }, 'Open'),
          h('button', { onclick: () => done([i.id]) }, 'Mark as read'),
        ),
      ),
    ),
    data.hasMore ? h('p', { class: 'muted' }, 'More after you mark these as read.') : null,
    previewCard,
  );
}

// ---------- pulse (home) ----------

const SEEN_KEY = () => `commonroom-pulse-seen-${me.id}`;

/** Count-only daily or 7-day highlights recap (UTC). Buttons swap the card in place. */
function recapCard(recap, weekly = null) {
  const data = weekly ?? recap;
  const t = data.tasks;
  const line = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
  const heading = weekly
    ? 'Highlights for the last 7 days (UTC)'
    : `Recap for ${recap.day === today ? 'today' : recap.day} (UTC)`;
  const gameLine = weekly
    ? weekly.games
      ? `Crew chain: ${line(weekly.games.rounds, 'round', 'rounds')} (${weekly.games.won} won), ${line(weekly.games.words, 'word', 'words')} by ${line(weekly.games.players, 'player', 'players')}`
      : null
    : recap.game
      ? `Crew chain (${recap.game.theme}): ${line(recap.game.words, 'word', 'words')} by ${line(recap.game.players, 'player', 'players')}, ${recap.game.state === 'won' ? 'finished' : recap.game.state === 'open' ? 'still open' : 'closed'}`
      : null;
  const card = h(
    'section',
    { class: 'card', 'aria-labelledby': 'recap-h' },
    h('h2', { id: 'recap-h' }, heading),
    weekly ? h('p', { class: 'muted' }, `${weekly.startDay} through ${weekly.endDay} (UTC)`) : null,
    h(
      'p',
      {},
      [
        line(t.finished, 'task finished', 'tasks finished'),
        line(t.sentBack, 'sent back', 'sent back'),
        line(t.blocked, 'blocked', 'blocked'),
        line(t.handedOff, 'handed off', 'handed off'),
      ].join(' · '),
    ),
    t.finishedList.length
      ? h(
          'ul',
          {},
          ...t.finishedList.map((f) =>
            h(
              'li',
              {},
              h('a', { href: `#/work/${f.id}` }, f.title),
              f.finishedBy ? ` · ${nameOf(f.finishedBy)}` : '',
            ),
          ),
        )
      : null,
    data.cafe
      ? h(
          'p',
          {},
          `Café: ${line(data.cafe.posts, 'post', 'posts')} from ${line(data.cafe.people, 'person', 'people')}`,
        )
      : null,
    gameLine ? h('p', {}, gameLine) : null,
    h(
      'div',
      { class: 'actions' },
      h(
        'button',
        {
          type: 'button',
          'aria-pressed': String(!weekly && recap.day === today),
          onclick: () => swap(today),
        },
        'Today',
      ),
      h(
        'button',
        {
          type: 'button',
          'aria-pressed': String(!weekly && recap.day === yesterday),
          onclick: () => swap(yesterday),
        },
        'Yesterday',
      ),
      h(
        'button',
        {
          type: 'button',
          'aria-pressed': String(Boolean(weekly)),
          onclick: () => swapWeekly(),
        },
        'Last 7 days',
      ),
    ),
  );
  const gen = navGen;
  let swapId = 0;
  async function swap(day) {
    const id = ++swapId;
    try {
      const { recap: next } = await api(`/api/recap?day=${day}`);
      if (navGen !== gen || !card.isConnected || id !== swapId) return;
      const focused = card.contains(document.activeElement);
      const updated = recapCard(next);
      card.replaceWith(updated);
      say('');
      if (focused) updated.querySelector('button[aria-pressed="true"]')?.focus();
    } catch (err) {
      if (navGen !== gen || !card.isConnected || id !== swapId) return;
      say(err.message);
      if (err.status === 401) route('#/login');
    }
  }
  async function swapWeekly() {
    const id = ++swapId;
    try {
      const { weekly: next } = await api('/api/recap/weekly');
      if (navGen !== gen || !card.isConnected || id !== swapId) return;
      const focused = card.contains(document.activeElement);
      const updated = recapCard(recap, next);
      card.replaceWith(updated);
      say('');
      if (focused) updated.querySelector('button[aria-pressed="true"]')?.focus();
    } catch (err) {
      if (navGen !== gen || !card.isConnected || id !== swapId) return;
      say(err.message);
      if (err.status === 401) route('#/login');
    }
  }
  return card;
}

function pulseActivityCard(id, heading, tasks, empty, detail) {
  return h(
    'section',
    { class: 'card', 'aria-labelledby': id },
    h('h2', { id }, heading),
    tasks.length
      ? h(
          'ul',
          { class: 'pulse-activity-list' },
          ...tasks
            .slice(0, 10)
            .map((t) =>
              h(
                'li',
                {},
                h('a', { href: `#/work/${t.id}` }, t.title),
                h('div', { class: 'pulse-detail' }, detail(t)),
              ),
            ),
        )
      : h('p', { class: 'pulse-detail' }, empty),
  );
}

function repositoryCard(tasks, params) {
  const { groups } = repositoryIndex(tasks);
  const selected = params.get('repo');
  if (selected !== null && (!groups.has(selected) || params.getAll('repo').length !== 1)) {
    return h(
      'section',
      { class: 'card', 'aria-labelledby': 'repo-title' },
      h('h2', { id: 'repo-title' }, 'Repository progress'),
      h('p', {}, 'Repository unavailable in this workspace.'),
      h('a', { href: '#/pulse' }, 'Reset repository'),
    );
  }
  if (!tasks.length) return null;
  const picker = h('select', { id: 'pulse-repository' }, repositoryOptions(groups));
  if (selected) picker.value = selected;
  const details = h('div', { class: 'repo-details' });
  const summary = h('p', { class: 'pulse-detail', role: 'status' });
  function draw() {
    const repo = picker.value;
    const items = groups.get(repo);
    const count = (key) => items.filter(attentionFilters[key]).length;
    const done = count('done');
    summary.textContent = done + ' of ' + plural(items.length, 'tracked task') + ' done';
    const action = (key, label) =>
      h(
        'a',
        { href: workLink(repo, key) },
        h('span', {}, label),
        h('strong', {}, String(count(key))),
      );
    details.replaceChildren(
      h('progress', { value: done, max: items.length, 'aria-label': 'Tracked tasks done' }),
      h(
        'div',
        { class: 'repo-actions' },
        action('review', 'Pending review'),
        action('reviewable', 'You can review'),
        action('waiting', 'Waiting for a prerequisite'),
        action('blocked', 'Blocked'),
        action('handoff', 'Needs handoff'),
        action('done', 'Done'),
      ),
      h('a', { href: workLink(repo, 'all') }, 'All tracked tasks'),
    );
  }
  picker.addEventListener('change', () => {
    history.replaceState(null, '', '#/pulse?' + new URLSearchParams({ repo: picker.value }));
    draw();
  });
  draw();
  return h(
    'section',
    { class: 'card repo-progress', 'aria-labelledby': 'repo-title' },
    h('h2', { id: 'repo-title' }, 'Repository progress'),
    h('label', { for: 'pulse-repository' }, 'Repository'),
    picker,
    summary,
    details,
  );
}

async function pulsePage(params) {
  const gen = navGen;
  const [{ tasks }, inbox, cafe, { recap }, crew, st] = await Promise.all([
    api('/api/tasks'),
    api('/api/inbox?limit=1'),
    api('/api/cafe/today'),
    api('/api/recap'),
    me.role === 'owner' ? api('/api/crew') : Promise.resolve(null),
    me.role === 'owner' ? api('/api/statuses') : Promise.resolve(null),
  ]);
  const waiting = Object.values(inbox.unreadCounts ?? {}).reduce((a, b) => a + b, 0);
  const reviews = tasks.filter(attentionFilters.reviewable);
  const stuck = tasks.filter((t) => t.state === 'needs_handoff' || t.state === 'blocked');
  const attention = [...reviews, ...stuck];
  const dueNow = tasks.filter(isDue);
  // The last visit is stored in this browser only; a first visit looks back a week.
  const seen = localStorage.getItem(SEEN_KEY()) ?? new Date(Date.now() - 7 * 864e5).toISOString();
  const finished = tasks
    .filter((t) => t.state === 'done' && t.updatedAt > seen)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const metric = (n, label, hint, href) =>
    h(
      'li',
      {},
      h(
        'a',
        { class: 'card pulse-metric', 'data-active': String(n > 0), href },
        h('strong', {}, String(n)),
        h('span', { class: 'pulse-metric-label' }, label),
        h('span', { class: 'pulse-detail' }, hint),
      ),
    );
  const shown = setPage(
    gen,
    'Pulse',
    h(
      'div',
      { class: 'pulse' },
      h(
        'section',
        { class: 'pulse-banner', 'aria-labelledby': 'pulse-overview' },
        h('h2', { id: 'pulse-overview' }, 'Workspace overview'),
        h(
          'p',
          {},
          waiting || attention.length
            ? 'Start with your inbox or open a task that needs attention.'
            : 'No unread items, reviews for you, blocks or handoffs right now.',
        ),
      ),
      h(
        'ul',
        { class: 'pulse-metrics', 'aria-label': 'Workspace counts', role: 'list' },
        metric(waiting, 'Waiting on you', 'Open your inbox', '#/inbox'),
        metric(
          reviews.length,
          'Ready for review',
          'Open the Work board',
          workLink('all', 'reviewable'),
        ),
        metric(
          stuck.length,
          'Needs handoff or blocked',
          'Open the Work board',
          workLink('all', 'stuck'),
        ),
        metric(
          dueNow.length,
          'Due today or overdue',
          'Open the Work board',
          workLink('all', 'due'),
        ),
      ),
      h(
        'div',
        { class: 'pulse-columns' },
        h(
          'div',
          { class: 'pulse-stack' },
          repositoryCard(tasks, params),
          pulseActivityCard(
            'pulse-attention',
            'Needs attention',
            attention,
            'No reviews for you, blocked tasks or handoffs right now.',
            (t) => [LABEL[t.state], t.claimantId ? ` · ${nameOf(t.claimantId)}` : ''],
          ),
          pulseActivityCard(
            'pulse-finished',
            'Finished since you last looked',
            finished,
            'No newly finished tasks. The daily recap still tracks completed work by day.',
            (t) => [
              t.claimantId ? personLine(t.claimantId) : 'The owner',
              ` · ${when(t.updatedAt)}`,
            ],
          ),
        ),
        h(
          'div',
          { class: 'pulse-stack' },
          recapCard(recap),
          crew ? crewCard(crew.crew, st?.statuses) : null,
          h(
            'section',
            { class: 'card', 'aria-labelledby': 'pulse-cafe' },
            h('h2', { id: 'pulse-cafe' }, 'Café today'),
            h('p', { class: 'pulse-detail' }, h('a', { href: '#/fun' }, cafe.prompt)),
          ),
        ),
      ),
    ),
  );
  if (shown) localStorage.setItem(SEEN_KEY(), new Date().toISOString());
}

// ---------- approvals ----------

const STATUS_LABEL = {
  pending: 'Waiting for a decision',
  approved: 'Approved',
  declined: 'Declined',
  expired: 'Expired',
};

/** The exact parameters an approval was requested with, shown as plain text before any decision. */
function paramsText(params) {
  if (params === null || params === undefined) return 'None';
  if (typeof params === 'object' && Object.keys(params).length === 0) return 'None';
  return JSON.stringify(params, null, 2);
}

function approvalCard(a, decide) {
  const isOwner = me.role === 'owner';
  return h(
    'article',
    { class: `card approval ${a.status}` },
    h('h2', {}, a.action),
    h(
      'dl',
      {},
      h('dt', {}, 'Asked by'),
      h('dd', {}, personLine(a.requestedBy)),
      h('dt', {}, 'Scope'),
      h('dd', {}, a.scope),
      h('dt', {}, 'Exact parameters'),
      h('dd', {}, h('pre', { class: 'params' }, paramsText(a.params))),
      h('dt', {}, a.status === 'pending' ? 'Expires' : 'Status'),
      h(
        'dd',
        {},
        a.status === 'pending'
          ? when(a.expiresAt)
          : `${STATUS_LABEL[a.status] ?? a.status}${a.decidedBy ? ` by ${nameOf(a.decidedBy)}` : ''}`,
      ),
      a.taskId ? h('dt', {}, 'Task') : null,
      a.taskId ? h('dd', {}, h('a', { href: `#/work/${a.taskId}` }, 'Open the task')) : null,
    ),
    a.status === 'pending' && isOwner
      ? h(
          'div',
          { class: 'actions' },
          h('button', { class: 'primary', onclick: () => decide(a, 'approved') }, 'Approve'),
          h('button', { onclick: () => decide(a, 'declined') }, 'Decline'),
        )
      : null,
  );
}

/** Lists approvals newest first, 50 at a time, or shows one request when given its id. */
async function approvalsPage(id) {
  const gen = navGen;
  const decide = (a, decision) =>
    act(async () => {
      await api(`/api/approvals/${a.id}/decide`, {
        method: 'POST',
        body: { version: a.version, decision },
        idem: true,
      });
      // The owner may have moved on while the request was in flight: don't pull them back.
      if (navGen !== gen) return;
      say(decision === 'approved' ? `Approved: ${a.action}` : `Declined: ${a.action}`);
      await approvalsPage(id);
    });
  const note = h(
    'p',
    { class: 'muted' },
    'An approval is a record of a decision. Approving here does not run anything by itself.',
  );
  if (id) {
    const { approval } = await api(`/api/approvals/${encodeURIComponent(id)}`);
    setPage(
      gen,
      'Approval',
      note,
      approvalCard(approval, decide),
      h('p', {}, h('a', { href: '#/approvals' }, 'All approvals')),
    );
    return;
  }
  const list = h('div', { class: 'approval-list' });
  const more = h('div', { class: 'actions' });
  const load = async (before) => {
    const page = await api(
      `/api/approvals${before ? `?before=${encodeURIComponent(before)}` : ''}`,
    );
    if (navGen !== gen) return;
    list.append(...page.approvals.map((a) => approvalCard(a, decide)));
    more.replaceChildren(
      page.nextCursor
        ? h('button', { onclick: () => act(() => load(page.nextCursor)) }, 'Show older requests')
        : '',
    );
    if (!before && page.approvals.length === 0) {
      list.append(h('p', { class: 'muted' }, 'No approval requests yet.'));
    }
  };
  await load();
  setPage(gen, 'Approvals', note, list, more);
}

// ---------- audit log (owner only) ----------

function auditTargetLink(action, target) {
  if (!target) return null;
  const enc = encodeURIComponent(target);
  if (action.startsWith('task.')) return h('a', { href: `#/work/${enc}` }, `Task ${target}`);
  if (action.startsWith('approval.'))
    return h('a', { href: `#/approvals/${enc}` }, `Approval ${target}`);
  if (action === 'room.create') return h('a', { href: `#/rooms/${enc}` }, `Room ${target}`);
  return h('span', { class: 'muted' }, `Target: ${target}`);
}

async function auditPage() {
  const gen = navGen;
  if (me.kind !== 'human' || me.role !== 'owner') {
    setPage(
      gen,
      'Audit log',
      h('p', { class: 'muted' }, 'Only the workspace owner can view this.'),
    );
    return;
  }
  const actionPick = h('select', { id: 'audit-action' }, h('option', { value: '' }, 'All actions'));
  const actorPick = h(
    'select',
    { id: 'audit-actor' },
    h('option', { value: '' }, 'Anyone'),
    [...members.values()].map((m) =>
      h('option', { value: m.id }, `${m.displayName} (@${m.handle})`),
    ),
  );
  const list = h('div', {});
  const more = h('div', { class: 'actions' });
  let reqGen = 0;

  const load = async (before) => {
    const myReq = ++reqGen;
    const params = new URLSearchParams({ limit: '50' });
    if (actionPick.value) params.set('action', actionPick.value);
    if (actorPick.value) params.set('actorId', actorPick.value);
    if (before) params.set('before', before);
    const page = await api(`/api/audit?${params.toString()}`);
    if (gen !== navGen || myReq !== reqGen) return;
    if (page.events.some((e) => e.actorId && !members.has(e.actorId))) {
      await loadMembers();
      if (gen !== navGen || myReq !== reqGen) return;
      const prevActor = actorPick.value;
      actorPick.replaceChildren(
        h('option', { value: '' }, 'Anyone'),
        ...[...members.values()].map((m) =>
          h('option', { value: m.id }, `${m.displayName} (@${m.handle})`),
        ),
      );
      actorPick.value = prevActor;
    }
    if (!before) {
      const prevAction = actionPick.value;
      const actions =
        prevAction && !page.actions.includes(prevAction)
          ? [...page.actions, prevAction].sort()
          : page.actions;
      actionPick.replaceChildren(
        h('option', { value: '' }, 'All actions'),
        ...actions.map((a) => h('option', { value: a }, a)),
      );
      actionPick.value = prevAction;
      list.replaceChildren();
    }
    if (!before && page.events.length === 0) {
      list.append(h('p', { class: 'muted' }, 'No matching audit events.'));
    } else {
      list.append(
        ...page.events.map((e) =>
          h(
            'div',
            { class: 'card' },
            h(
              'div',
              { class: 'who-line' },
              h('span', { class: 'badge' }, e.action),
              ' ',
              e.actorId ? personLine(e.actorId) : h('span', {}, 'CommonRoom'),
              h(
                'span',
                { class: 'muted' },
                ' · ',
                h('time', { datetime: e.createdAt }, when(e.createdAt)),
              ),
            ),
            e.target
              ? h('div', { class: 'muted audit-target' }, auditTargetLink(e.action, e.target))
              : null,
          ),
        ),
      );
    }
    more.replaceChildren(
      page.nextCursor
        ? h('button', { onclick: () => act(() => load(page.nextCursor)) }, 'Show older events')
        : '',
    );
  };

  actionPick.addEventListener('change', () => act(() => load()));
  actorPick.addEventListener('change', () => act(() => load()));
  const filters = h(
    'div',
    { class: 'row filters', role: 'search', 'aria-label': 'Filter audit events' },
    h('label', { for: 'audit-action' }, 'Action'),
    actionPick,
    h('label', { for: 'audit-actor' }, 'Actor'),
    actorPick,
  );
  const retentionSlot = h('div', {});
  setPage(
    gen,
    'Audit log',
    h('p', {}, h('a', { href: '#/people' }, 'Back to People')),
    h(
      'p',
      { class: 'muted' },
      'Read-only record of workspace actions. Message bodies, tokens, and passwords are never logged here.',
    ),
    retentionSlot,
    filters,
    list,
    more,
  );
  const loadRetention = async () => {
    const { retention, bounds } = await api('/api/retention');
    if (gen !== navGen) return;
    const field = (key, label) => {
      const id = `ret-${key}`;
      const b = bounds[key];
      const input = h('input', {
        id,
        type: 'number',
        min: b.min,
        max: b.max,
        step: 1,
        required: true,
        value: retention[key],
      });
      return {
        key,
        input,
        nodes: [h('label', { for: id }, `${label} (${b.min}–${b.max} days)`), input],
      };
    };
    const fields = [
      field('receiptDays', 'Idempotency receipts'),
      field('deliveryDays', 'Acked inbox items'),
      field('checkinDays', 'Check-in records'),
      field('auditDays', 'Audit log events'),
    ];
    const form = h(
      'form',
      {
        class: 'stack',
        'aria-label': 'Retention settings',
        onsubmit: (e) => {
          e.preventDefault();
          act(async () => {
            const body = {};
            for (const f of fields) body[f.key] = Number(f.input.value);
            const res = await api('/api/retention', { method: 'POST', body });
            if (gen !== navGen) return;
            for (const f of fields) f.input.value = String(res.retention[f.key]);
            try {
              await load();
            } catch {
              // Retention already saved; keep confirmation visible.
            }
            if (gen !== navGen) return;
            say('Saved retention settings.');
          });
        },
      },
      h(
        'p',
        { class: 'muted' },
        'Pruned at startup and hourly. Messages, tasks, approvals, and games are never pruned.',
      ),
      ...fields.flatMap((f) => f.nodes),
      h(
        'div',
        { class: 'actions' },
        h('button', { class: 'primary', type: 'submit' }, 'Save retention'),
      ),
    );
    retentionSlot.replaceChildren(
      h('details', { class: 'card' }, h('summary', {}, 'Retention settings'), form),
    );
  };
  await Promise.all([load(), loadRetention()]);
}

// ---------- routing ----------

function route(hash) {
  if (location.hash !== hash) location.hash = hash;
  else render();
}

async function render() {
  if (!me) return loginPage();
  const [path, ...query] = location.hash.split('?');
  const [, page, id] = path.split('/');
  const gen = ++navGen;
  say('');
  try {
    if (page === 'work') await workPage(id, new URLSearchParams(query.join('?')));
    else if (page === 'fun') await funPage();
    else if (page === 'people') await peoplePage();
    else if (page === 'audit') await auditPage();
    else if (page === 'search') await searchPage();
    else if (page === 'inbox') await inboxPage();
    else if (page === 'pulse') await pulsePage(new URLSearchParams(query.join('?')));
    else if (page === 'approvals') await approvalsPage(id);
    else await roomsPage(id);
  } catch (e) {
    if (gen !== navGen) return; // you already moved on; this error is about the old page
    say(e.message);
    if (e.status === 401) route('#/login');
  }
}

async function start() {
  try {
    const r = await api('/api/me');
    me = r.me;
  } catch {
    me = null;
    return loginPage();
  }
  await loadMembers();
  nav.hidden = false;
  whoEl.replaceChildren(
    `${me.displayName} `,
    h(
      'button',
      {
        onclick: () =>
          act(async () => {
            await api('/api/auth/logout', { method: 'POST', body: {} });
            me = null;
            loginPage();
          }),
      },
      'Sign out',
    ),
  );
  if (!location.hash || location.hash === '#/login') location.hash = '#/pulse';
  else render();
}

// The skip link moves focus to the page without touching the hash, which holds the route.
document.querySelector('.skip')?.addEventListener('click', (e) => {
  e.preventDefault();
  main.focus();
});

window.addEventListener('hashchange', () => {
  if (!location.hash.startsWith('#/')) return;
  if (location.hash === '#/login') {
    me = null;
    loginPage();
  } else render();
});
start();
