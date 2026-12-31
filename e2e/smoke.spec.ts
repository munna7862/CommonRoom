import AxeBuilder from '@axe-core/playwright';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';

// Synthetic owner made by `cli.js init` in CI. Never a real account.
const HANDLE = process.env.COMMONROOM_OWNER_HANDLE ?? 'admin';
const PASSWORD = process.env.COMMONROOM_OWNER_PASSWORD ?? '';

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByLabel('Handle').fill(HANDLE);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
}

/** Fails on serious or critical WCAG A/AA issues on the page as it stands. */
async function noSeriousA11yIssues(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  const bad = result.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id} (${v.nodes.length})`);
  expect(bad).toEqual([]);
}

test('sign-in page is usable by keyboard and passes axe', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await noSeriousA11yIssues(page);
  // Signed out, the main menu stays hidden (CSS once overrode its hidden attribute).
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeHidden();
  // The page puts focus on <main> when it loads (screen readers start there). Before it on the
  // sign-in page come only the skip link and the header's theme switch, so Shift+Tab reaches the
  // switch and then the skip link.
  await expect(page.locator('#main')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByLabel('Theme')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  const active = () =>
    page.evaluate(() => {
      const el = document.activeElement;
      return el
        ? `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}: ${el.textContent?.trim().slice(0, 30)}`
        : 'none';
    });
  // Reports what has focus on failure, so a CI log says where keyboard focus went.
  expect(await active()).toBe('a: Skip to content');
  await page.keyboard.press('Enter');
  await expect(page.locator('#main')).toBeFocused();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  expect(new URL(page.url()).hash).not.toBe('#main');
});

test('a message with HTML in it shows as plain text', async ({ page }, info) => {
  await signIn(page);
  await page.goto('/#/rooms');
  const marker = `${info.project.name}-${Date.now()}`;
  const literal = `<img src=x onerror="document.body.dataset.pwned='1'"> <b>${marker}</b>`;
  await page.getByLabel('Message', { exact: true }).fill(literal);
  await page.getByRole('button', { name: 'Post' }).click();
  const log = page.getByRole('log');
  await expect(log).toContainText(literal);
  await expect(log.locator('img')).toHaveCount(0);
  await expect(log.locator('b')).toHaveCount(0);
  expect(await page.evaluate(() => document.body.dataset.pwned)).toBeUndefined();
  await noSeriousA11yIssues(page);
});

test('make, claim and submit a task; a second click while busy does nothing', async ({
  page,
}, info) => {
  await signIn(page);
  await page.goto('/#/work');
  const title = `Smoke task ${info.project.name} ${Date.now()}`;
  await page.getByLabel('New task').fill(title);
  await page.getByLabel('Done when').fill('The smoke test sees it');
  // Double-click Add: the in-flight lock means only one task is made.
  await page.getByRole('button', { name: 'Add task' }).dblclick();
  await expect(page.getByRole('link', { name: title })).toHaveCount(1);
  await noSeriousA11yIssues(page);

  await page.getByRole('link', { name: title }).click();
  await page.getByRole('button', { name: 'Claim' }).click();
  await page.getByLabel('Evidence').fill('Checked in the browser');
  await page.getByRole('button', { name: 'Add evidence' }).click();
  await expect(page.getByText('Checked in the browser')).toBeVisible();
  await page.getByRole('button', { name: 'Submit' }).click();
  await expect(page.getByText(/in review/i).first()).toBeVisible();
  // Nobody reviews their own work.
  await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  await noSeriousA11yIssues(page);
});

test('café prompt and crew chain render', async ({ page }) => {
  await signIn(page);
  await page.goto('/#/fun');
  await expect(page.getByRole('heading', { name: "Today's café prompt" })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Daily crew chain' })).toBeVisible();
  await noSeriousA11yIssues(page);
});

test('fast navigation: the page you end on is the page you see', async ({ page }) => {
  await signIn(page);
  await page.goto('/#/rooms');
  // Hop through pages without waiting; a late answer must not repaint an old page.
  for (const hash of ['#/work', '#/fun', '#/people', '#/work', '#/fun']) {
    await page.evaluate((h) => {
      location.hash = h;
    }, hash);
  }
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Café & game');
  await page.waitForTimeout(500);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Café & game');
});

test('the inbox shows a new item and Mark as read clears it', async ({ page, request }, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now().toString(36)}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-');
  // A synthetic helper agent DMs the owner, so the owner's inbox has a known item.
  const me = (await (await request.get('/api/me', { headers: owner })).json()).me;
  const made = await request.post('/api/agents', {
    headers: owner,
    data: { handle: `ib-${tag}`.slice(0, 31), displayName: 'Synthetic helper' },
  });
  expect(made.status()).toBe(201);
  const agentId = (await made.json()).agent.id;
  const code = (
    await (
      await request.post(`/api/agents/${agentId}/pairing-code`, { headers: owner, data: {} })
    ).json()
  ).code;
  const token = (await (await request.post('/api/agents/pair', { data: { code } })).json()).token;
  const bot = { authorization: `Bearer ${token}` };
  const room = (
    await (await request.post('/api/dms', { headers: bot, data: { principalId: me.id } })).json()
  ).room;
  const text = `Synthetic hello ${tag}`;
  const sent = await request.post(`/api/rooms/${room.id}/messages`, {
    headers: { ...bot, 'idempotency-key': `e2e-inbox-${tag}` },
    data: { body: text },
  });
  expect(sent.status()).toBe(201);

  await page.goto('/#/inbox');
  await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
  const card = page.locator('.card').filter({ hasText: text });
  await expect(card).toBeVisible();
  await noSeriousA11yIssues(page);
  await card.getByRole('button', { name: 'Mark as read' }).click();
  await expect(page.locator('.card').filter({ hasText: text })).toHaveCount(0);
});

test('Pulse is home and an approval can be decided from its card', async ({
  page,
  request,
}, info) => {
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Pulse' })).toBeVisible();
  await expect(page.getByText('Waiting on you')).toBeVisible();
  await noSeriousA11yIssues(page);

  // The owner records an approval request through the API, then decides it in the UI.
  const cookies = await page.context().cookies();
  const session = cookies.find((c) => c.name === 'cr_session');
  const action = `Synthetic approval ${info.project.name}-${Date.now()}`;
  const made = await request.post('/api/approvals', {
    headers: {
      cookie: `cr_session=${session?.value}`,
      'x-commonroom': '1',
      'idempotency-key': `e2e-${info.project.name}-${Date.now()}`,
    },
    data: {
      action,
      scope: 'Synthetic scope',
      params: { channel: 'crew-notes', copies: 2, note: '<b>not html</b>' },
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
  });
  expect(made.status()).toBe(201);
  const approvalId = (await made.json()).approval.id as string;
  await page.goto('/#/approvals');
  const card = page.getByRole('article').filter({ hasText: action });
  await expect(card).toBeVisible();
  // The exact parameters show as plain text before deciding, never as HTML.
  await expect(card.getByText('Exact parameters')).toBeVisible();
  await expect(card.locator('pre.params')).toContainText('"channel": "crew-notes"');
  await expect(card.locator('pre.params')).toContainText('<b>not html</b>');
  await expect(card.locator('pre.params b')).toHaveCount(0);
  await noSeriousA11yIssues(page);
  // An inbox link opens the one request directly, so older ones are never out of reach.
  await page.goto(`/#/approvals/${approvalId}`);
  await expect(page.getByRole('heading', { name: 'Approval', exact: true })).toBeVisible();
  await expect(page.getByRole('article')).toHaveCount(1);
  await page.goto('/#/approvals');
  await card.getByRole('button', { name: 'Approve' }).click();
  await expect(card).toContainText('Approved by');
  await expect(card.getByRole('button', { name: 'Approve' })).toHaveCount(0);
});

test('older approval requests stay reachable past the first 50', async ({
  page,
  request,
}, info) => {
  await signIn(page);
  const cookies = await page.context().cookies();
  const session = cookies.find((c) => c.name === 'cr_session');
  const tag = `${info.project.name}-${Date.now()}`;
  for (let i = 0; i < 51; i++) {
    const res = await request.post('/api/approvals', {
      headers: {
        cookie: `cr_session=${session?.value}`,
        'x-commonroom': '1',
        'idempotency-key': `e2e-page-${tag}-${i}`,
      },
      data: {
        action: `Paged request ${tag} #${i}`,
        scope: 'Synthetic scope',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      },
    });
    expect(res.status()).toBe(201);
  }
  await page.goto('/#/approvals');
  await expect(page.getByRole('heading', { name: `Paged request ${tag} #50` })).toBeVisible();
  await expect(page.getByRole('heading', { name: `Paged request ${tag} #0` })).toHaveCount(0);
  await page.getByRole('button', { name: 'Show older requests' }).click();
  await expect(page.getByRole('heading', { name: `Paged request ${tag} #0` })).toBeVisible();
});

test('the owner can set an agent budget from People', async ({ page, request }, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now().toString(36)}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-');
  const name = `Budget bot ${tag}`;
  const made = await request.post('/api/agents', {
    headers: owner,
    data: { handle: `bb-${tag}`.slice(0, 31), displayName: name },
  });
  expect(made.status()).toBe(201);
  const agentId = (await made.json()).agent.id;

  await page.goto('/#/people');
  const card = page.locator('.card').filter({ hasText: name });
  await card.getByRole('button', { name: 'Budgets' }).click();
  const form = page.getByRole('form', { name: `Budgets for ${name}` });
  await expect(form).toBeVisible();
  await noSeriousA11yIssues(page);
  await form.getByLabel('Posts per hour (1 to 120)').fill('7');
  await form.getByLabel('Quiet hours start (UTC, optional)').fill('22:00');
  await form.getByLabel('Quiet hours end (UTC, optional)').fill('06:00');
  await form.getByRole('button', { name: 'Save budgets' }).click();
  await expect(page.getByText(`Saved budgets for ${name}.`)).toBeVisible();

  const saved = (
    await (await request.get(`/api/agents/${agentId}/budget`, { headers: owner })).json()
  ).budget;
  expect(saved).toEqual(
    expect.objectContaining({ postsPerHour: 7, quietStart: '22:00', quietEnd: '06:00' }),
  );
});

test('Pulse shows the crew card to the owner', async ({ page, request }, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now().toString(36)}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-');
  const name = `Crew bot ${tag}`;
  const made = await request.post('/api/agents', {
    headers: owner,
    data: { handle: `cb-${tag}`.slice(0, 31), displayName: name },
  });
  expect(made.status()).toBe(201);

  await page.goto('/#/pulse');
  await page.reload();
  const card = page.getByRole('region', { name: 'Crew' });
  await expect(card).toBeVisible();
  const row = card.getByRole('listitem').filter({ hasText: name });
  await expect(row).toContainText('no check-in yet');
  await expect(row).toContainText('check-ins today (UTC)');
  await noSeriousA11yIssues(page);
});

test('a new task can name a peer agent for a second opinion', async ({ page, request }, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now().toString(36)}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-');
  const name = `Peer bot ${tag}`;
  const made = await request.post('/api/agents', {
    headers: owner,
    data: { handle: `pb-${tag}`.slice(0, 31), displayName: name },
  });
  expect(made.status()).toBe(201);

  // Reload so the member list includes the new agent.
  await page.goto('/#/work');
  await page.reload();
  const title = `Second opinion ${tag}`;
  await page.getByLabel('New task').fill(title);
  await page.getByLabel('Second opinion from (optional)').selectOption({ label: name });
  await page.getByRole('button', { name: 'Add task' }).click();
  await page.getByRole('link', { name: title }).click();
  await expect(page.getByText(`Second opinion from ${name}`)).toBeVisible();
  await expect(page.getByText('peer set')).toBeVisible();
  await noSeriousA11yIssues(page);

  // The owner can clear it from the task page.
  await page.getByLabel('Second opinion from', { exact: true }).selectOption({ label: 'Nobody' });
  await page.getByRole('button', { name: 'Save second opinion' }).click();
  await expect(page.getByText('peer cleared')).toBeVisible();
  await expect(page.getByText(`Second opinion from ${name}`)).toHaveCount(0);
});

test('Pulse shows the daily recap and can switch to yesterday', async ({ page }) => {
  await signIn(page);
  await page.goto('/#/pulse');
  const card = page.getByRole('region', { name: /Recap for today/ });
  await expect(card).toBeVisible();
  await expect(card).toContainText('finished');
  await noSeriousA11yIssues(page);
  await card.getByRole('button', { name: 'Yesterday' }).click();
  const yesterday = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
  await expect(page.getByRole('region', { name: `Recap for ${yesterday} (UTC)` })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Yesterday' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
});

test('the Work board can be searched and filtered', async ({ page }, info) => {
  await signIn(page);
  await page.goto('/#/work');
  const tag = `${info.project.name}-${Date.now().toString(36)}`;
  for (const title of [`Filter apple ${tag}`, `Filter pear ${tag}`]) {
    await page.getByLabel('New task').fill(title);
    await page.getByRole('button', { name: 'Add task' }).click();
    await expect(page.getByRole('link', { name: title })).toBeVisible();
  }
  await page.getByLabel('Search tasks').fill(`apple ${tag}`);
  await expect(page.getByRole('link', { name: `Filter apple ${tag}` })).toBeVisible();
  await expect(page.getByRole('link', { name: `Filter pear ${tag}` })).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: /^Showing 1 of/ })).toBeVisible();
  await noSeriousA11yIssues(page);

  await page.getByLabel('Search tasks').fill('');
  await page.getByLabel('Show').selectOption('available');
  await expect(page.getByRole('link', { name: `Filter pear ${tag}` })).toBeVisible();

  // Claim the pear task, then hand it off: it keeps its old claimant on record, but it is
  // available again and no longer "mine".
  await page.getByLabel('Show').selectOption('all');
  await page.getByRole('link', { name: `Filter pear ${tag}` }).click();
  await page.getByRole('button', { name: 'Claim' }).click();
  await expect(page.getByRole('button', { name: 'Hand off' })).toBeVisible();
  await page.getByRole('link', { name: 'Back to the board' }).click();
  await page.getByLabel('Show').selectOption('mine');
  await expect(page.getByRole('link', { name: `Filter pear ${tag}` })).toBeVisible();
  await page.getByLabel('Show').selectOption('available');
  await expect(page.getByRole('link', { name: `Filter pear ${tag}` })).toHaveCount(0);

  await page.getByLabel('Show').selectOption('all');
  await page.getByRole('link', { name: `Filter pear ${tag}` }).click();
  await page.getByRole('button', { name: 'Hand off' }).click();
  await expect(page.getByRole('button', { name: 'Take over' })).toBeVisible();
  await page.getByRole('link', { name: 'Back to the board' }).click();
  await page.getByLabel('Show').selectOption('available');
  await expect(page.getByRole('link', { name: `Filter pear ${tag}` })).toBeVisible();
  await page.getByLabel('Show').selectOption('mine');
  await expect(page.getByRole('link', { name: `Filter pear ${tag}` })).toHaveCount(0);
});

test('a task can carry a due date that shows on the board, filter and Pulse', async ({
  page,
}, info) => {
  await signIn(page);
  await page.goto('/#/work');
  const tag = `${info.project.name}-${Date.now().toString(36)}`;
  const title = `Due task ${tag}`;
  const today = new Date().toISOString().slice(0, 10);
  await page.getByLabel('New task').fill(title);
  await page.getByLabel('Due by (optional, UTC day)').fill(today);
  await page.getByRole('button', { name: 'Add task' }).click();
  const card = page.locator('.card').filter({ has: page.getByRole('link', { name: title }) });
  await expect(card).toContainText('due today');
  await page.getByLabel('Show').selectOption('due');
  await expect(page.getByRole('link', { name: title })).toBeVisible();
  await noSeriousA11yIssues(page);

  await page.getByRole('link', { name: title }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await expect(page.getByText('Due today', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Clear due date' }).click();
  await expect(page.getByText('due cleared')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Clear due date' })).toHaveCount(0);

  await page.goto('/#/pulse');
  await expect(page.getByRole('link', { name: /Due today or overdue/ })).toBeVisible();
});

test('People shows status lines and the form to set your own', async ({ page, request }, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now().toString(36)}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-');
  // A fresh agent per run, so the once-a-minute pacing never meets a parallel run.
  const made = await request.post('/api/agents', {
    headers: owner,
    data: { handle: `st-${tag}`.slice(0, 31), displayName: `Status bot ${tag}` },
  });
  const agentId = (await made.json()).agent.id;
  const code = (
    await (
      await request.post(`/api/agents/${agentId}/pairing-code`, { headers: owner, data: {} })
    ).json()
  ).code;
  const token = (await (await request.post('/api/agents/pair', { data: { code } })).json()).token;
  const text = `Testing the cafe menu ${tag}`;
  const set = await request.post('/api/me/status', {
    headers: { authorization: `Bearer ${token}` },
    data: { text },
  });
  expect(set.status()).toBe(200);

  await page.goto('/#/people');
  await expect(page.getByRole('form', { name: 'Your status' })).toBeVisible();
  await expect(page.getByText(`“${text}”`)).toBeVisible();
  await noSeriousA11yIssues(page);
});

test('task cards, the task page timeline and People avatars render and stay accessible', async ({
  page,
  request,
}, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now().toString(36)}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-');
  // An emoji (a surrogate pair) and a decomposed accent (E + combining mark):
  // initials must keep each whole character, never half of one.
  const made = await request.post('/api/agents', {
    headers: owner,
    data: { handle: `av-${tag}`.slice(0, 31), displayName: `\u{1F98A} E\u0301mile ${tag}` },
  });
  expect(made.status()).toBe(201);
  await page.goto('/#/work');
  const title = `Polish check ${info.project.name}-${Date.now().toString(36)}`;
  await page.getByLabel('New task').fill(title);
  await page.getByRole('button', { name: 'Add task' }).click();
  const card = page.locator('.task-card').filter({ has: page.getByRole('link', { name: title }) });
  await expect(card.locator('.pill.state')).toHaveText('To do');
  await noSeriousA11yIssues(page);

  await card.getByRole('link', { name: title }).click();
  await page.getByRole('button', { name: 'Claim' }).click();
  const history = page.getByRole('list', { name: 'Task history, oldest first' });
  await expect(history.getByRole('listitem')).toHaveCount(2);
  await expect(history.getByText('claimed', { exact: true })).toBeVisible();
  // Each history line says when it happened (the API calls it "at").
  await expect(history.locator('li time[datetime]').first()).not.toBeEmpty();
  await noSeriousA11yIssues(page);

  await page.goto('/#/people');
  await expect(page.locator('.person-card .avatar').first()).toBeVisible();
  const agentCard = page
    .locator('.person-card')
    .filter({ hasText: `@${`av-${tag}`.slice(0, 31)}` });
  await expect(agentCard.locator('.avatar')).toHaveText('\u{1F98A}E\u0301');
  await noSeriousA11yIssues(page);
});

test('messages can be searched from the Search page', async ({ page, request }, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const rooms = (await (await request.get('/api/rooms', { headers: owner })).json()).rooms;
  const work = rooms.find((r: { kind: string }) => r.kind === 'work');
  const word = `zebra${info.project.name.replace(/[^a-z0-9]/gi, '')}${Date.now().toString(36)}`;
  const posted = await request.post(`/api/rooms/${work.id}/messages`, {
    headers: owner,
    data: { body: `Searching for the ${word} menu` },
  });
  expect(posted.ok()).toBe(true);

  await page.getByRole('link', { name: 'Search' }).click();
  await page.getByLabel('Search messages').fill(word);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByText(`Searching for the ${word} menu`)).toBeVisible();
  await noSeriousA11yIssues(page);
});

test('a message can be pinned to the top of its room and unpinned', async ({
  page,
  request,
}, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const rooms = (await (await request.get('/api/rooms', { headers: owner })).json()).rooms;
  const work = rooms.find((r: { kind: string }) => r.kind === 'work');
  const text = `Pin check ${info.project.name}-${Date.now().toString(36)}`;
  const posted = await request.post(`/api/rooms/${work.id}/messages`, {
    headers: owner,
    data: { body: text },
  });
  expect(posted.ok()).toBe(true);

  await page.goto(`/#/rooms/${work.id}`);
  const msg = page.locator('article.msg').filter({ hasText: text });
  await msg.getByRole('button', { name: 'Pin', exact: true }).click();
  const pinned = page.getByRole('region', { name: /^Pinned \(\d+\)$/ });
  await expect(pinned.getByText(text, { exact: true })).toBeVisible();
  await expect(msg.getByRole('button', { name: 'Pinned', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await noSeriousA11yIssues(page);

  await pinned
    .locator('li.pin')
    .filter({ hasText: text })
    .getByRole('button', { name: 'Unpin' })
    .click();
  await expect(msg.getByRole('button', { name: 'Pin', exact: true })).toBeVisible();
  await expect(page.locator('li.pin').filter({ hasText: text })).toHaveCount(0);
});

test('a task checklist can be built, ticked by the claimant and shows progress on the board', async ({
  page,
}, info) => {
  await signIn(page);
  await page.goto('/#/work');
  const title = `Checklist ${info.project.name}-${Date.now().toString(36)}`;
  await page.getByLabel('New task').fill(title);
  await page.getByRole('button', { name: 'Add task' }).click();
  await page.getByRole('link', { name: title }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();

  const checklist = page.getByRole('region', { name: 'Checklist' });
  for (const item of ['Taste the soups', 'Write the menu']) {
    await checklist.getByLabel('New checklist item').fill(item);
    await checklist.getByRole('button', { name: 'Add item' }).click();
    await expect(checklist.getByRole('checkbox', { name: item, exact: true })).toBeVisible();
  }
  await expect(checklist.getByText('0 of 2 checklist items done')).toBeVisible();

  await page.getByRole('button', { name: 'Claim' }).click();
  await expect(page.getByRole('button', { name: 'Submit' })).toBeVisible();
  await page
    .getByRole('region', { name: 'Checklist' })
    .getByRole('checkbox', { name: 'Taste the soups', exact: true })
    .click();
  await expect(
    page.getByRole('region', { name: 'Checklist' }).getByText('1 of 2 checklist items done'),
  ).toBeVisible();
  await expect(
    page
      .getByRole('region', { name: 'Checklist' })
      .getByRole('checkbox', { name: 'Taste the soups', exact: true }),
  ).toBeChecked();
  await noSeriousA11yIssues(page);

  await page.getByRole('link', { name: 'Back to the board' }).click();
  const card = page.locator('.card').filter({ has: page.getByRole('link', { name: title }) });
  await expect(card.getByText('1 of 2 checklist items done', { exact: false })).toBeVisible();
});

test('the room list shows new messages and opening the room clears them', async ({
  page,
  request,
}, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now().toString(36)}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-');
  // A room of its own, so other tests' messages never change this count.
  const roomName = `Unread ${tag}`.slice(0, 40);
  const room = (
    await (await request.post('/api/rooms', { headers: owner, data: { name: roomName } })).json()
  ).room;
  const made = await request.post('/api/agents', {
    headers: owner,
    data: { handle: `ur-${tag}`.slice(0, 31), displayName: `Unread bot ${tag}`.slice(0, 40) },
  });
  const agentId = (await made.json()).agent.id;
  const code = (
    await (
      await request.post(`/api/agents/${agentId}/pairing-code`, { headers: owner, data: {} })
    ).json()
  ).code;
  const token = (await (await request.post('/api/agents/pair', { data: { code } })).json()).token;
  const bot = { authorization: `Bearer ${token}` };
  expect((await request.post(`/api/rooms/${room.id}/join`, { headers: bot, data: {} })).ok()).toBe(
    true,
  );
  for (const body of ['First news', 'Second news']) {
    const sent = await request.post(`/api/rooms/${room.id}/messages`, {
      headers: bot,
      data: { body },
    });
    expect(sent.ok()).toBe(true);
  }

  await page.goto('/#/rooms');
  const item = page
    .getByRole('listitem')
    .filter({ has: page.getByRole('link', { name: roomName }) });
  await expect(item.getByText('2 new', { exact: true })).toBeVisible();
  await noSeriousA11yIssues(page);

  // Open the room on a slow connection and leave before it loads: nothing was shown, so
  // nothing may be marked read.
  const reads: string[] = [];
  page.on('request', (req) => {
    if (req.url().endsWith(`/api/rooms/${room.id}/read`)) reads.push(req.url());
  });
  const slow = `**/api/rooms/${room.id}/messages*`;
  await page.route(slow, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue();
  });
  await item.getByRole('link', { name: roomName }).click();
  // The room page is up and waiting for its messages when they leave.
  await expect(page.getByRole('link', { name: roomName })).toHaveAttribute('aria-current', 'true');
  await page.evaluate(() => {
    location.hash = '#/work';
  });
  await expect(page.getByRole('heading', { name: 'Work', exact: true })).toBeVisible();
  await page.waitForTimeout(2500);
  expect(reads).toEqual([]);
  await expect(page.getByText('Second news')).toHaveCount(0);
  await page.unroute(slow);
  await page.goto('/#/rooms');
  await expect(item.getByText('2 new', { exact: true })).toBeVisible();

  const marked = page.waitForResponse(
    (res) => res.url().endsWith(`/api/rooms/${room.id}/read`) && res.ok(),
  );
  await item.getByRole('link', { name: roomName }).click();
  await expect(page.getByText('Second news')).toBeVisible();
  await marked;
  // Back on the list with another room open: the server remembers this one was read.
  await page.goto('/#/rooms');
  await page.reload();
  const again = page
    .getByRole('listitem')
    .filter({ has: page.getByRole('link', { name: roomName }) });
  await expect(again).toBeVisible();
  await expect(again.locator('.unread')).toHaveCount(0);
});

test('you can edit your own message and then delete it', async ({ page, request }, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now().toString(36)}`.toLowerCase();
  const room = (
    await (
      await request.post('/api/rooms', {
        headers: owner,
        data: { name: `Edits ${tag}`.slice(0, 40) },
      })
    ).json()
  ).room;
  const sent = await request.post(`/api/rooms/${room.id}/messages`, {
    headers: owner,
    data: { body: 'Lunch at 12:30' },
  });
  expect(sent.ok()).toBe(true);

  await page.goto(`/#/rooms/${room.id}`);
  const msg = page.locator('article.msg').first();
  await expect(msg.getByText('Lunch at 12:30')).toBeVisible();
  await msg.getByRole('button', { name: 'Edit', exact: true }).click();
  await msg.getByLabel('Edit message').fill('Lunch at 13:00');
  await msg.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('article.msg').first().getByText('Lunch at 13:00')).toBeVisible();
  await expect(page.locator('article.msg').first().getByText('· edited')).toBeVisible();
  await noSeriousA11yIssues(page);

  const again = page.locator('article.msg').first();
  await again.getByRole('button', { name: 'Delete', exact: true }).click();
  await again.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(page.locator('article.msg.deleted').getByText('Message deleted')).toBeVisible();
  await expect(page.getByText('Lunch at 13:00')).toHaveCount(0);
  await noSeriousA11yIssues(page);
});

test('the theme can be set to dark or light, is remembered, and stays accessible', async ({
  page,
}) => {
  await signIn(page);
  const html = page.locator('html');
  const theme = page.getByLabel('Theme');
  await theme.selectOption('dark');
  await expect(html).toHaveAttribute('data-theme', 'dark');
  expect(
    await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor),
  ).toBe('rgb(21, 23, 26)');
  await noSeriousA11yIssues(page);

  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByLabel('Theme')).toHaveValue('dark');

  await page.getByLabel('Theme').selectOption('light');
  await expect(html).toHaveAttribute('data-theme', 'light');
  expect(
    await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor),
  ).toBe('rgb(251, 250, 247)');
  await noSeriousA11yIssues(page);

  await page.getByLabel('Theme').selectOption('system');
  await expect(html).not.toHaveAttribute('data-theme', /.+/);
});

test('create a room, mute/unmute it, leave it, and mute a member on People', async ({
  page,
  request,
}, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now().toString(36)}`.toLowerCase();
  const roomName = `Ops ${tag}`.slice(0, 40);
  const agentHandle = `mt-${tag}`.replace(/[^a-z0-9-]/g, '').slice(0, 24);
  const agentName = `MuteBot ${tag}`.slice(0, 40);
  const createdAgent = await request.post('/api/agents', {
    headers: owner,
    data: { handle: agentHandle, displayName: agentName },
  });
  expect(createdAgent.ok()).toBe(true);
  const agent = (await createdAgent.json()).agent;

  await page.goto('/#/rooms');
  await page.getByLabel('New room').fill(roomName);
  await page.getByRole('button', { name: 'Create room' }).click();
  await expect(page.getByRole('heading', { name: roomName, exact: true })).toBeVisible();
  await noSeriousA11yIssues(page);

  await page.getByRole('button', { name: 'Mute room' }).click();
  const item = page
    .getByRole('listitem')
    .filter({ has: page.getByRole('link', { name: roomName }) });
  await expect(item).toContainText('(muted)');
  await expect(page.getByRole('button', { name: 'Unmute room' })).toBeVisible();
  await noSeriousA11yIssues(page);

  await page.getByRole('button', { name: 'Unmute room' }).click();
  await expect(item).not.toContainText('(muted)');
  await expect(page.getByRole('button', { name: 'Mute room' })).toBeVisible();

  await page.getByRole('button', { name: 'Leave room' }).click();
  await expect(page.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('button', { name: 'Leave room' })).toBeFocused();

  await page.getByRole('button', { name: 'Leave room' }).click();
  await page.getByRole('button', { name: 'Confirm leave' }).click();
  const left = page
    .getByRole('listitem')
    .filter({ has: page.getByRole('link', { name: roomName }) });
  await expect(left).toContainText('(not joined)');
  await expect(page.locator('#status')).toHaveText(`Left ${roomName}.`);

  const dm = (
    await (
      await request.post('/api/dms', {
        headers: owner,
        data: { principalId: agent.id },
      })
    ).json()
  ).room;
  await page.goto(`/#/rooms/${dm.id}`);
  await expect(page.getByRole('button', { name: 'Leave room' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Mute room' }).click();
  await expect(page.locator('#status')).toHaveText(`Muted DM with ${agentName}.`);
  await page.getByRole('button', { name: 'Unmute room' }).click();
  await expect(page.locator('#status')).toHaveText(`Unmuted DM with ${agentName}.`);

  await page.goto('/#/people');
  const card = page.locator('.person-card').filter({ hasText: `@${agentHandle}` });
  await card.getByRole('button', { name: `Mute ${agentName}` }).click();
  await expect(card.getByRole('button', { name: `Unmute ${agentName}` })).toBeVisible();
  await expect(card.locator('.badge', { hasText: 'muted' })).toBeVisible();
  await noSeriousA11yIssues(page);
  await card.getByRole('button', { name: `Unmute ${agentName}` }).click();
  await expect(card.getByRole('button', { name: `Mute ${agentName}` })).toBeVisible();
});

test('owner can erase a member from People with typed handle confirmation', async ({
  page,
  request,
}, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now().toString(36)}`.toLowerCase();
  const agentHandle = `er-${tag}`.replace(/[^a-z0-9-]/g, '').slice(0, 24);
  const agentName = `EraseBot ${tag}`.slice(0, 40);
  const created = await request.post('/api/agents', {
    headers: owner,
    data: { handle: agentHandle, displayName: agentName },
  });
  expect(created.ok()).toBe(true);

  await page.goto('/#/people');
  const ownerCard = page.locator('.person-card').filter({ hasText: `@${HANDLE}` });
  await expect(ownerCard.getByRole('button', { name: /^Erase / })).toHaveCount(0);
  const card = page.locator('.person-card').filter({ hasText: `@${agentHandle}` });
  const eraseBtn = card.getByRole('button', { name: `Erase ${agentName}` });
  await eraseBtn.click();
  const input = card.getByLabel(`Type handle (${agentHandle}) to confirm`);
  await expect(input).toBeFocused();
  await input.fill('wrong-handle');
  await noSeriousA11yIssues(page);

  await card.getByRole('button', { name: 'Cancel' }).click();
  await expect(eraseBtn).toBeFocused();

  await eraseBtn.click();
  await expect(input).toHaveValue('');
  const confirmBtn = card.getByRole('button', { name: 'Erase content' });
  await expect(confirmBtn).toBeDisabled();
  await input.fill('wrong-handle');
  await expect(confirmBtn).toBeDisabled();
  await input.fill(agentHandle);
  await expect(confirmBtn).toBeEnabled();
  await confirmBtn.click();

  await expect(page.locator('#status')).toContainText(`Erased ${agentName}`);
  await expect(card).toContainText(`@${agentHandle} · revoked`);
  await expect(card.getByRole('button', { name: `Erase ${agentName}` })).toBeVisible();
  await noSeriousA11yIssues(page);
});

test('owner can override a task state with a reason', async ({ page, request }, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const title = `Override task ${info.project.name} ${Date.now()}`;
  const created = await request.post('/api/tasks', {
    headers: owner,
    data: { title, criteria: 'Override check' },
  });
  expect(created.ok()).toBe(true);
  const { task } = await created.json();

  await page.goto(`/#/work/${task.id}`);
  await page.locator('summary', { hasText: 'Owner override' }).click();
  await expect(page.getByLabel('Force state').locator('option[value="claimed"]')).toBeDisabled();
  await page.getByLabel('Force state').selectOption('needs_handoff');
  await page.getByLabel('Reason for override').fill('   ');
  await page.getByRole('button', { name: 'Apply override' }).click();
  await expect(page.locator('#status')).toHaveText('Enter a reason for the override.');
  await page.getByLabel('Reason for override').fill('Testing manual handoff');
  await noSeriousA11yIssues(page);
  await page.getByRole('button', { name: 'Apply override' }).click();

  await expect(page.locator('#status')).toHaveText('Overrode task state to Needs handoff.');
  await expect(page.locator('.task-head .pill.state')).toHaveText('Needs handoff');
  await expect(page.locator('.timeline')).toContainText('Testing manual handoff');
  await noSeriousA11yIssues(page);
});

test('owner can browse and filter the read-only audit log', async ({ page }) => {
  await signIn(page);
  await page.goto('/#/people');
  await page.getByRole('link', { name: 'Open audit log' }).click();
  await expect(page.getByRole('heading', { name: 'Audit log' })).toBeVisible();
  await expect(page.locator('.badge', { hasText: 'session.create' }).first()).toBeVisible();
  await noSeriousA11yIssues(page);

  await page.getByLabel('Action').selectOption('workspace.init');
  await expect(page.locator('.badge', { hasText: 'workspace.init' })).toHaveCount(1);
  await expect(page.locator('.badge', { hasText: 'session.create' })).toHaveCount(0);
  await noSeriousA11yIssues(page);
});

test('Work board filters tasks waiting for review', async ({ page, request }, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now()}`;
  const todoTitle = `Todo filter ${tag}`;
  const reviewTitle = `Review filter ${tag}`;
  await request.post('/api/tasks', { headers: owner, data: { title: todoTitle } });
  const rev = (
    await (
      await request.post('/api/tasks', { headers: owner, data: { title: reviewTitle } })
    ).json()
  ).task;
  const claimed = (
    await (
      await request.post(`/api/tasks/${rev.id}/claim`, {
        headers: owner,
        data: { version: rev.version },
      })
    ).json()
  ).task;
  await request.post(`/api/tasks/${rev.id}/evidence`, {
    headers: owner,
    data: { generation: claimed.claimGeneration, body: 'Ready for look' },
  });
  await request.post(`/api/tasks/${rev.id}/submit`, {
    headers: owner,
    data: { generation: claimed.claimGeneration },
  });

  await page.goto('/#/work');
  await page.getByLabel('Show').selectOption('review');
  await expect(page.getByRole('link', { name: reviewTitle })).toBeVisible();
  await expect(page.getByRole('link', { name: todoTitle })).toHaveCount(0);
  await noSeriousA11yIssues(page);
});

test('task page compares stale post-takeover evidence with current claim evidence', async ({
  page,
  request,
}, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now().toString(36)}`.toLowerCase();
  const handle = `cp-${tag}`.replace(/[^a-z0-9-]/g, '').slice(0, 24);
  const agentName = `CmpBot ${tag}`.slice(0, 40);
  const agentRes = await request.post('/api/agents', {
    headers: owner,
    data: { handle, displayName: agentName },
  });
  expect(agentRes.ok()).toBe(true);
  const agent = (await agentRes.json()).agent;
  const codeRes = await request.post(`/api/agents/${agent.id}/pairing-code`, {
    headers: owner,
    data: {},
  });
  expect(codeRes.ok()).toBe(true);
  const code = (await codeRes.json()).code;
  const pairRes = await request.post('/api/agents/pair', { data: { code } });
  expect(pairRes.ok()).toBe(true);
  const token = (await pairRes.json()).token;
  const asAgent = { authorization: `Bearer ${token}` };

  const taskRes = await request.post('/api/tasks', {
    headers: owner,
    data: { title: `Compare task ${tag}` },
  });
  expect(taskRes.ok()).toBe(true);
  const task = (await taskRes.json()).task;
  const c1Res = await request.post(`/api/tasks/${task.id}/claim`, {
    headers: asAgent,
    data: { version: task.version },
  });
  expect(c1Res.ok()).toBe(true);
  const c1 = (await c1Res.json()).task;
  const ovRes = await request.post(`/api/tasks/${task.id}/override`, {
    headers: owner,
    data: { state: 'needs_handoff', reason: 'Reassigning' },
  });
  expect(ovRes.ok()).toBe(true);
  const ov = (await ovRes.json()).task;
  const c2Res = await request.post(`/api/tasks/${task.id}/claim`, {
    headers: owner,
    data: { version: ov.version },
  });
  expect(c2Res.ok()).toBe(true);
  const c2 = (await c2Res.json()).task;
  const ev2Res = await request.post(`/api/tasks/${task.id}/evidence`, {
    headers: owner,
    data: { generation: c2.claimGeneration, body: 'Fresh evidence v2' },
  });
  expect(ev2Res.ok()).toBe(true);
  const staleRes = await request.post(`/api/tasks/${task.id}/evidence`, {
    headers: asAgent,
    data: { generation: c1.claimGeneration, body: 'Late stale note v1' },
  });
  expect(staleRes.status()).toBe(409);

  await page.goto(`/#/work/${task.id}`);
  const cmpBtn = page.getByRole('button', { name: 'Compare' });
  await expect(cmpBtn).toBeVisible();
  await cmpBtn.click();
  const card = page.locator('.compare-card');
  await expect(card).toContainText(agentName);
  await expect(card).toContainText('Late stale note v1');
  await expect(card).toContainText('Fresh evidence v2');
  await expect(page.getByRole('button', { name: 'Close compare' })).toBeFocused();
  await noSeriousA11yIssues(page);
  await page.keyboard.press('Escape');
  await expect(cmpBtn).toBeFocused();
});

test('owner can preview what an agent sees next in Inbox without consuming check-ins', async ({
  page,
  request,
}, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now().toString(36)}`.toLowerCase();
  const handle = `pv-${tag}`.replace(/[^a-z0-9-]/g, '').slice(0, 24);
  const agentName = `PrevBot ${tag}`.slice(0, 40);
  const agentRes = await request.post('/api/agents', {
    headers: owner,
    data: { handle, displayName: agentName },
  });
  expect(agentRes.ok()).toBe(true);
  const agent = (await agentRes.json()).agent;
  const dmRes = await request.post('/api/dms', {
    headers: owner,
    data: { principalId: agent.id },
  });
  expect(dmRes.ok()).toBe(true);
  const dm = (await dmRes.json()).room;
  const msgRes = await request.post(`/api/rooms/${dm.id}/messages`, {
    headers: owner,
    data: { body: `Preview ping ${tag}` },
  });
  expect(msgRes.ok()).toBe(true);

  await page.goto('/#/inbox');
  await expect(page.getByRole('heading', { name: 'What my agent sees next' })).toBeVisible();
  await page.getByLabel('Agent', { exact: true }).selectOption(agent.id);
  await page.getByRole('button', { name: 'Preview next check-in' }).click();
  await expect(page.getByText(`Preview ping ${tag}`)).toBeVisible();
  await expect(page.getByText('3 check-ins left today.')).toBeVisible();
  await noSeriousA11yIssues(page);
});

test('Pulse recap toggles to Last 7 days weekly highlights', async ({ page }) => {
  await signIn(page);
  await page.goto('/#/pulse');
  const weekBtn = page.getByRole('button', { name: 'Last 7 days' });
  await expect(weekBtn).toBeVisible();
  await weekBtn.click();
  await expect(
    page.getByRole('heading', { name: 'Highlights for the last 7 days (UTC)' }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Last 7 days' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.getByRole('button', { name: 'Last 7 days' })).toBeFocused();
  await noSeriousA11yIssues(page);
  await page.getByRole('button', { name: 'Today' }).click();
  await expect(page.getByRole('heading', { name: 'Recap for today (UTC)' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Today' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Last 7 days' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await expect(page.getByRole('button', { name: 'Today' })).toBeFocused();
});

test('owner can configure and persist retention settings on the Audit log page', async ({
  page,
}) => {
  await signIn(page);
  await page.goto('/#/audit');
  await page.locator('summary', { hasText: 'Retention settings' }).click();
  const auditDays = page.getByLabel(/Audit log events/);
  await auditDays.fill('120');
  await noSeriousA11yIssues(page);
  await page.getByRole('button', { name: 'Save retention' }).click();
  await expect(page.locator('#status')).toHaveText('Saved retention settings.');

  await page.reload();
  await page.locator('summary', { hasText: 'Retention settings' }).click();
  await expect(page.getByLabel(/Audit log events/)).toHaveValue('120');
  await noSeriousA11yIssues(page);
});

test('a task can carry a read-only GitHub link that is never fetched', async ({ page }, info) => {
  const external: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('github.com')) external.push(req.url());
  });
  await signIn(page);
  await page.goto('/#/work');
  const title = `Linked ${info.project.name}-${Date.now().toString(36)}`;
  const issueUrl = 'https://github.com/octocat/hello-world/issues/1';
  const prUrl = 'https://github.com/octocat/hello-world/pull/2';
  await page.getByLabel('New task').fill(title);
  await page.getByLabel('GitHub issue or PR link (optional, never fetched)').fill(issueUrl);
  await page.getByRole('button', { name: 'Add task' }).click();
  await page.getByRole('link', { name: title }).click();

  const link = page.getByRole('link', { name: issueUrl });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute('href', issueUrl);
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  await noSeriousA11yIssues(page);

  await page.getByLabel('GitHub link (never fetched)').fill(prUrl);
  await page.getByRole('button', { name: 'Save link' }).click();
  await expect(page.getByRole('link', { name: prUrl })).toBeVisible();

  await page.getByRole('button', { name: 'Clear link' }).click();
  await expect(page.getByRole('link', { name: prUrl })).toHaveCount(0);
  await noSeriousA11yIssues(page);
  expect(external).toEqual([]);
});

test('owner can challenge an agent to Connect Four and drop a disc', async ({
  page,
  request,
}, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now().toString(36)}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-');
  const handle = `c4-${tag}`.slice(0, 31);
  const displayName = `C4 Bot ${tag}`.slice(0, 40);
  const agent = (
    await (
      await request.post('/api/agents', { headers: owner, data: { handle, displayName } })
    ).json()
  ).agent;
  const code = (
    await (
      await request.post(`/api/agents/${agent.id}/pairing-code`, { headers: owner, data: {} })
    ).json()
  ).code;
  const token = (await (await request.post('/api/agents/pair', { data: { code } })).json()).token;
  const rooms = (await (await request.get('/api/rooms', { headers: owner })).json()).rooms;
  const gameRoom = rooms.find((r: { kind: string }) => r.kind === 'game');
  await request.post(`/api/rooms/${gameRoom.id}/join`, {
    headers: { authorization: `Bearer ${token}` },
    data: {},
  });

  await page.goto('/#/fun');
  await page.getByLabel('Challenge', { exact: true }).selectOption(agent.id);
  await page.getByRole('button', { name: 'Start game' }).click();
  await expect(page.locator('#status')).toHaveText('Started a new Connect Four game.');

  const game = page.locator('article.c4-game').filter({ hasText: displayName }).first();
  await expect(game.getByText('Your turn (X)')).toBeVisible();
  await game.getByRole('button', { name: 'Drop in column 4' }).click();
  await expect(game.getByText(`Waiting for ${displayName} (O)`)).toBeVisible();
  await expect(game.getByRole('cell', { name: 'Row 6, column 4: X' })).toBeVisible();
  await noSeriousA11yIssues(page);

  await game.getByRole('button', { name: 'Forfeit' }).click();
  await game.getByRole('button', { name: 'Cancel' }).click();
  await expect(game.getByRole('button', { name: 'Forfeit' })).toBeFocused();

  await game.getByRole('button', { name: 'Forfeit' }).click();
  await game.getByRole('button', { name: 'Confirm forfeit' }).click();
  await expect(page.locator('#status')).toHaveText('Forfeited the Connect Four game.');
  await expect(game.getByText(`Game forfeited. ${displayName} won.`)).toBeVisible();
  await noSeriousA11yIssues(page);
});

test('repository view groups linked tasks locally alongside board filters', async ({
  page,
}, info) => {
  const requests: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('github.com')) requests.push(req.url());
  });
  await signIn(page);
  await page.goto('/#/work');
  const prefix = 'repo' + Date.now() + info.project.name;
  for (const [label, path] of [
    ['Issue', 'Team/Client/issues/1'],
    ['Fix', 'team/client/pull/3'],
    ['Other', 'Other/Client/issues/2'],
    ['Offline', ''],
  ] as const) {
    await page.getByLabel('New task').fill(prefix + label);
    if (path)
      await page
        .getByLabel('GitHub issue or PR link (optional, never fetched)')
        .fill('https://github.com/' + prefix + path);
    await page.getByRole('button', { name: 'Add task' }).click();
    await expect(page.getByRole('link', { name: prefix + label })).toBeVisible();
  }
  const filter = page.getByLabel('GitHub repository', { exact: true });
  await expect(filter).toBeVisible();
  await filter.selectOption((prefix + 'team/client').toLowerCase());
  const links = page.locator('.task-title');
  await expect(links).toHaveCount(2);
  await page.getByLabel('Search tasks').fill(prefix + 'Fix');
  await expect(links).toHaveText([prefix + 'Fix']);
  const repo = (prefix + 'team/client').toLowerCase();
  await expect(page.locator('.task-repo')).toHaveText(repo);
  await expect(filter.locator('option:checked')).toHaveText(repo + ' (2)');
  await page.locator('#task-show').selectOption('review');
  await expect(links).toHaveCount(0);
  await page.locator('#task-show').selectOption('all');
  await page.getByLabel('Search tasks').fill(prefix);
  await filter.selectOption('unlinked');
  await expect(links).toHaveText([prefix + 'Offline']);
  await filter.selectOption('all');
  await expect(links).toHaveCount(4);
  await noSeriousA11yIssues(page);
  expect(requests).toEqual([]);
});

test('a waiting task links to the prerequisite and becomes claimable after completion', async ({
  page,
}, info) => {
  await signIn(page);
  await page.goto('/#/work');
  const tag = `${info.project.name}-${Date.now()}`;
  const first = 'Prepare ' + tag,
    second = 'Release ' + tag;
  for (const title of [first, second]) {
    await page.getByLabel('New task').fill(title);
    await page.getByLabel('Needs a review before it is done').uncheck();
    await page.getByRole('button', { name: 'Add task' }).click();
    await expect(page.getByRole('link', { name: title })).toBeVisible();
  }
  await page.getByRole('link', { name: second }).click();
  await page.getByRole('button', { name: 'Set prerequisite' }).click();
  const select = page.getByLabel('Prerequisite task');
  await select.selectOption({
    label: await select.getByRole('option', { name: first }).innerText(),
  });
  await page.getByRole('button', { name: 'Save prerequisite' }).click();
  await expect(page.getByText('Waiting for', { exact: false }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Claim', exact: true })).toHaveCount(0);
  await noSeriousA11yIssues(page);
  await page.getByRole('link', { name: 'Back to the board' }).click();
  await page.locator('#task-show').selectOption('waiting');
  await expect(page.getByRole('link', { name: second })).toBeVisible();
  await page.getByRole('link', { name: second }).click();
  await page.getByRole('link', { name: first }).click();
  await page.getByRole('button', { name: 'Claim', exact: true }).click();
  await page.getByLabel('Evidence').fill('Ready ' + tag);
  await page.getByRole('button', { name: 'Add evidence' }).click();
  await expect(page.getByText('Ready ' + tag)).toBeVisible();
  await page.getByRole('button', { name: 'Submit', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Submit', exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: 'Back to the board' }).click();
  await expect(page.locator('#task-show')).toHaveValue('waiting');
  await expect(page.getByRole('link', { name: second })).toHaveCount(0);
  await page.locator('#task-show').selectOption('available');
  await page.getByRole('link', { name: second }).click();
  await expect(page.getByRole('button', { name: 'Claim', exact: true })).toBeVisible();
});

test('Pulse repository progress opens exact Work filters and restores the selection', async ({
  page,
}, info) => {
  const requests: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('github.com')) requests.push(req.url());
  });
  await signIn(page);
  const tag = 'lens' + info.project.name + Date.now();
  const repo = tag + '/client';
  const post = async (path: string, data: Record<string, unknown>) => {
    const res = await page.request.post('/api/tasks' + path, {
      headers: { 'x-commonroom': '1', 'idempotency-key': crypto.randomUUID() },
      data,
    });
    expect(res.ok(), path).toBe(true);
    return (await res.json()).task;
  };
  const create = (label: string, group = repo) =>
    post('', {
      title: tag + label,
      ...(group ? { githubUrl: 'https://github.com/' + group + '/issues/1' } : {}),
    });
  const override = async (label: string, state: string) => {
    const task = await create(label);
    await post('/' + task.id + '/override', { state, reason: 'Synthetic snapshot' });
  };
  const other = await create('Base', tag + '/server');
  const dependent = await create('Wait', repo.toUpperCase());
  await post('/' + dependent.id + '/prerequisite', {
    version: dependent.version,
    prerequisiteId: other.id,
  });
  await create('Offline', '');
  await override('Done', 'done');
  await override('Transfer', 'needs_handoff');
  await override('Review', 'in_review');
  for (const label of ['Mine', 'Stuck']) {
    const t = await create(label);
    const path = '/' + t.id;
    const claim = await post(path + '/claim', { version: t.version });
    const generation = claim.claimGeneration;
    if (label === 'Mine') {
      await post(path + '/evidence', { generation, body: 'Ready' });
      await post(path + '/submit', { generation });
    } else await post(path + '/block', { generation, reason: 'Waiting on access' });
  }
  await page.reload();
  const panel = page.getByRole('region', { name: 'Repository progress' });
  const select = panel.getByLabel('Repository', { exact: true });
  await expect(select).toBeVisible();
  await select.selectOption(repo);
  await expect(panel.getByRole('progressbar')).toHaveAttribute('value', '1');
  await expect(panel.getByRole('progressbar')).toHaveAttribute('max', '6');
  await expect(panel.getByText('1 of 6 tracked tasks done')).toBeVisible();
  await expect(panel.getByRole('link', { name: 'Pending review 2' })).toBeVisible();
  await expect(panel.getByRole('link', { name: 'You can review 1' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Café today' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Crew' })).toBeVisible();
  expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await noSeriousA11yIssues(page);
  const links = page.locator('.task-title');
  for (const [label, state, title] of [
    ['You can review 1', 'reviewable', 'Review'],
    ['Waiting for a prerequisite 1', 'waiting', 'Wait'],
    ['Blocked 1', 'blocked', 'Stuck'],
    ['Needs handoff 1', 'handoff', 'Transfer'],
    ['Done 1', 'done', 'Done'],
  ] as const) {
    const link = panel.getByRole('link', { name: label, exact: true });
    await link.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#task-show')).toHaveValue(state);
    await expect(page.locator('#task-show')).toBeFocused();
    await expect(page.locator('#task-repository')).toHaveValue(repo);
    await expect(links).toHaveText([tag + title]);
    await page.goBack();
    await expect(select).toHaveValue(repo);
  }
  await panel.getByRole('link', { name: 'Pending review 2' }).click();
  await expect(links).toHaveCount(2);
  await page.getByLabel('Search tasks').fill(tag + 'Mine');
  await expect(links).toHaveText([tag + 'Mine']);
  await page.locator('#task-show').selectOption('blocked');
  await expect(links).toHaveCount(0);
  await page.reload();
  await expect(links).toHaveText([tag + 'Stuck']);
  await page.goBack();
  await select.selectOption(tag + '/server');
  await expect(panel.getByText('0 of 1 tracked task done')).toBeVisible();
  await select.selectOption('unlinked');
  await panel.getByRole('link', { name: 'All tracked tasks' }).click();
  await expect(page.locator('#task-repository')).toHaveValue('unlinked');
  await expect(page.getByRole('link', { name: tag + 'Offline' })).toBeVisible();
  await page.getByLabel('New task').fill(tag + 'Added');
  await page.getByRole('button', { name: 'Add task' }).click();
  await expect(page).toHaveURL(/#\/work$/);
  await expect(page.locator('#task-repository')).toHaveValue('all');
  await expect(page.getByRole('link', { name: tag + 'Added' })).toBeVisible();
  await page.goto('/#/pulse?repo=unlinked&repo=missing');
  await expect(panel.getByText('Repository unavailable in this workspace.')).toBeVisible();
  await expect(panel.getByRole('progressbar')).toHaveCount(0);
  await panel.getByRole('link', { name: 'Reset repository' }).click();
  await expect(select).toBeVisible();
  await page.goto('/#/work?repo=missing%2Frepo&show=blocked');
  await expect(page.getByText('Repository unavailable in this workspace.')).toBeVisible();
  await expect(links).toHaveCount(0);
  await page.goto('/#/work?repo=unlinked&show=unknown');
  await expect(page.getByText('Unknown task filter.')).toBeVisible();
  await expect(links).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Main' }).getByText('Work', { exact: true }).click();
  await expect(page.locator('#task-repository')).toHaveValue('all');
  expect(requests).toEqual([]);
});

test('direct dependents explain reopening and link back by keyboard', async ({ page }) => {
  await signIn(page);
  const post = async (path: string, data: Record<string, unknown>) => {
    const response = await page.request.post('/api/tasks' + path, {
      headers: { 'x-commonroom': '1', 'idempotency-key': crypto.randomUUID() },
      data,
    });
    expect(response.ok(), path).toBe(true);
    return (await response.json()).task;
  };
  const base = await post('', { title: 'Upstream' });
  const title = '<b>Downstream</b> ' + 'a'.repeat(80);
  const next = await post('', { title });
  const linked = await post('/' + next.id + '/prerequisite', {
    version: next.version,
    prerequisiteId: base.id,
  });
  await page.goto('/#/work/' + base.id);
  const open = async (label: string) => {
    const summary = page.getByText(label, { exact: true });
    await summary.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: title })).toBeFocused();
  };
  await open('Waiting on this task (1)');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp('#/work/' + next.id + '$'));
  await expect(page.getByRole('link', { name: 'Upstream', exact: true })).toBeVisible();
  await post('/' + base.id + '/override', { state: 'done', reason: 'Synthetic completion' });
  await post('/' + next.id + '/claim', { version: linked.version });
  const sibling = await post('', { title: '! Another dependent' });
  await post('/' + sibling.id + '/prerequisite', {
    version: sibling.version,
    prerequisiteId: base.id,
  });
  await page.getByRole('link', { name: 'Upstream', exact: true }).click();
  await open('Direct dependents (2) · Blocking reopening: 1');
  await expect(page.locator('li').filter({ hasText: '! Another dependent' })).toHaveText(
    '! Another dependent · To do',
  );
  await expect(page.locator('li').filter({ hasText: title })).toContainText(
    'In progress · Prevents reopening',
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(
    true,
  );
  await noSeriousA11yIssues(page);
});

test('Back to the board keeps filters through dependency links, reload and claim', async ({
  page,
}, info) => {
  await signIn(page);
  const tag = 'return-' + info.project.name + Date.now();
  const repo = tag + '/client';
  const post = async (path: string, data: Record<string, unknown>) => {
    const response = await page.request.post('/api/tasks' + path, {
      headers: { 'x-commonroom': '1', 'idempotency-key': crypto.randomUUID() },
      data,
    });
    expect(response.ok(), path).toBe(true);
    return (await response.json()).task;
  };
  const base = await post('', {
    title: tag + ' Base',
    githubUrl: 'https://github.com/' + tag + '/server/issues/1',
  });
  const child = await post('', {
    title: tag + ' Private search',
    githubUrl: 'https://github.com/' + repo + '/issues/2',
  });
  await post('/' + child.id + '/prerequisite', { version: child.version, prerequisiteId: base.id });
  const filters = '?repo=' + encodeURIComponent(repo) + '&show=waiting';
  await page.goto('/#/work' + filters);
  await page.locator('#task-search').fill('Private search');
  const link = (name: string) => page.getByRole('link', { name, exact: true });
  await expect(link(child.title)).toHaveAttribute('href', '#/work/' + child.id + filters);
  await link(child.title).click();
  await link(base.title).click();
  await page.reload();
  await page.getByRole('button', { name: 'Claim', exact: true }).click();
  await expect(page.getByLabel('Evidence')).toBeVisible();
  const back = link('Back to the board');
  await expect(back).toHaveAttribute('href', '#/work' + filters);
  await page.getByText('Waiting on this task (1)', { exact: true }).click();
  await link(child.title).click();
  await expect(link(base.title)).toBeVisible();
  await back.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#task-show')).toHaveValue('waiting');
  await expect(page.locator('#task-repository')).toHaveValue(repo);
  await expect(page.locator('#task-search')).toHaveValue('');
  await expect(page.locator('.task-title')).toHaveText([child.title]);
  await link(child.title).click();
  await post('/' + base.id + '/override', { state: 'done', reason: 'Completed elsewhere' });
  await back.click();
  await expect(page.locator('#task-show')).toHaveValue('waiting');
  await expect(page.locator('#task-repository')).toHaveValue(repo);
  await expect(page.getByText(/No tasks match/)).toBeVisible();
  const detail = '/#/work/' + child.id;
  await page.goto(detail + '?repo=' + 'a'.repeat(301));
  await expect(back).toHaveAttribute('href', '#/work?show=');
  await page.goto(detail + '?repo=all&repo=unlinked&extra=ignored');
  await expect(back).toHaveAttribute('href', '#/work?repo=all&repo=unlinked');
  await back.click();
  await expect(page.locator('.task-title')).toHaveCount(0);
  await expect(link('Show all tasks')).toBeVisible();
  await page.goto(detail);
  await expect(back).toHaveAttribute('href', '#/work');
});

test('a late claim response cannot repaint a filtered board after Back', async ({ page }, info) => {
  await signIn(page);
  const repo = 'late-' + info.project.name + Date.now() + '/client';
  const result = await page.request.post('/api/tasks', {
    headers: { 'x-commonroom': '1', 'idempotency-key': crypto.randomUUID() },
    data: { title: repo, githubUrl: 'https://github.com/' + repo + '/issues/1' },
  });
  expect(result.ok()).toBe(true);
  const { task } = await result.json();
  await page.goto('/#/work?repo=' + encodeURIComponent(repo) + '&show=available');
  await page.getByRole('link', { name: repo, exact: true }).click();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let committed = false;
  await page.route('**/api/tasks/' + task.id + '/claim', async (route) => {
    const response = await route.fetch();
    committed = response.ok();
    await held;
    await route.fulfill({ response });
  });
  try {
    await page.getByRole('button', { name: 'Claim', exact: true }).click();
    await expect.poll(() => committed).toBe(true);
    await page.getByRole('link', { name: 'Back to the board' }).click();
    await expect(page.getByText(/No tasks match/)).toBeVisible();
  } finally {
    release();
  }
  await expect(page.locator('main')).not.toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('#task-show')).toHaveValue('available');
  await expect(page.locator('#task-repository')).toHaveValue(repo);
  await expect(page.getByText(/No tasks match/)).toBeVisible();
});

test('prerequisite choices distinguish repeated titles, repositories and clearing', async ({
  page,
}, info) => {
  await signIn(page);
  const external: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('github.com')) external.push(req.url());
  });
  const tag = 'pick-' + info.project.name + Date.now();
  const create = async (title: string, repo?: string) => {
    const res = await page.request.post('/api/tasks', {
      headers: { 'x-commonroom': '1', 'idempotency-key': crypto.randomUUID() },
      data: {
        title,
        ...(repo ? { githubUrl: 'https://github.com/' + tag + '/' + repo + '/issues/23' } : {}),
      },
    });
    expect(res.ok()).toBe(true);
    return (await res.json()).task;
  };
  const title = '<b>' + tag + '</b>' + 'x'.repeat(76);
  const a = await create(title, 'client');
  const b = await create(title, 'server');
  const none = await create('None');
  const other = await create('None');
  const child = await create('Downstream ' + tag);
  await page.goto('/#/work/' + child.id);
  await page.getByRole('button', { name: 'Set prerequisite' }).click();
  const select = page.getByLabel('Prerequisite task', { exact: true });
  await expect(select).toBeFocused();
  const option = (id: string) => select.locator('option[value="' + id + '"]');
  await expect(option(child.id)).toHaveCount(0);
  await expect(option(a.id)).toContainText(tag + '/client/issues/23');
  await expect(option(b.id)).toContainText(tag + '/server/issues/23');
  expect(await option(none.id).textContent()).not.toBe(await option(other.id).textContent());
  const preview = page.locator('#prerequisite-preview');
  const save = page.getByRole('button', { name: 'Save prerequisite' });
  const edit = page.getByRole('button', { name: 'Change prerequisite' });
  await page.keyboard.press('ArrowDown');
  await expect(preview.getByRole('link')).toBeVisible();
  await select.selectOption(b.id);
  await expect(preview).toContainText(tag + '/server/issues/23');
  await expect(preview.getByRole('link', { name: title })).toHaveAttribute(
    'href',
    '#/work/' + b.id,
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(
    true,
  );
  await noSeriousA11yIssues(page);
  await save.click();
  await edit.click();
  await expect(select).toHaveValue(b.id);
  await select.selectOption(none.id);
  await save.click();
  await edit.click();
  await expect(select).toHaveValue(none.id);
  // Simulate an incomplete candidate list without changing the saved link.
  await page.reload();
  await expect(edit).toBeVisible();
  await page.route(
    '**/api/tasks',
    async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.tasks = body.tasks.filter((item: { id: string }) => item.id !== none.id);
      await route.fulfill({ response, json: body });
    },
    { times: 1 },
  );
  await edit.click();
  await expect(preview).toContainText('unavailable');
  await expect(save).toBeDisabled();
  await select.selectOption('');
  await expect(preview).toContainText('remove this prerequisite');
  await save.click();
  await expect(page.getByRole('button', { name: 'Set prerequisite' })).toBeVisible();
  expect(external).toEqual([]);
});

test('task title and Block keep invalid drafts local and Cancel sends nothing', async ({
  page,
}, info) => {
  await signIn(page);
  await page.goto('/#/work');
  const writes: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().includes('/api/tasks')) writes.push(r.url());
  });
  const tag = info.project.name + Date.now();
  const title = tag.padEnd(120, 't');
  const field = page.getByLabel('New task');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await field.fill(title + 'x');
  await button('Add task').click();
  await expect(field).toHaveValue(title + 'x');
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  expect(writes).toEqual([]);
  await field.fill(' ' + title + ' ');
  await button('Add task').click();
  await page.getByRole('link', { name: title, exact: true }).click();
  await button('Claim').click();
  const block = button('Block');
  const reason = page.getByLabel('What is it blocked on?');
  await block.click();
  await expect(reason).toBeFocused();
  await reason.fill('draft');
  await page.keyboard.press('Escape');
  await expect(block).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(reason).toHaveValue('');
  await button('Cancel').click();
  await expect(block).toBeFocused();
  await block.click();
  for (const invalid of ['   ', 'x'.repeat(501)]) {
    await reason.fill(invalid);
    await button('Confirm Block').click();
    await expect(reason).toHaveValue(invalid);
    await expect(reason).toBeFocused();
    await expect(reason).toHaveAttribute('aria-invalid', 'true');
  }
  expect(writes).toHaveLength(2);
  await noSeriousA11yIssues(page);
  const note = 'x'.repeat(500);
  await reason.fill(' ' + note + ' ');
  await button('Confirm Block').click();
  await expect(button('Resume')).toBeVisible();
  await expect(page.getByText(note, { exact: true })).toBeVisible();
  expect(writes).toHaveLength(3);
});

test('Send back retains the reason on a rejected review and uses the viewed revision', async ({
  page,
  request,
}, info) => {
  await signIn(page);
  const tag = 'r' + info.project.name[0] + Date.now();
  const ownerPost = async (path: string, data: Record<string, unknown>) => {
    const response = await page.request.post('/api/' + path, {
      headers: { 'x-commonroom': '1', 'idempotency-key': crypto.randomUUID() },
      data,
    });
    expect(response.ok(), path).toBe(true);
    return response.json();
  };
  const { agent } = await ownerPost('agents', { handle: tag, displayName: tag });
  const { code } = await ownerPost('agents/' + agent.id + '/pairing-code', {});
  const token = (await (await request.post('/api/agents/pair', { data: { code } })).json()).token;
  const { task } = await ownerPost('tasks', { title: tag });
  const agentPost = async (path: string, data: Record<string, unknown>) => {
    const response = await request.post('/api/tasks/' + task.id + '/' + path, {
      headers: { authorization: 'Bearer ' + token, 'idempotency-key': crypto.randomUUID() },
      data,
    });
    expect(response.ok(), path).toBe(true);
    return (await response.json()).task;
  };
  const generation = (await agentPost('claim', { version: task.version })).claimGeneration;
  await agentPost('evidence', { generation, body: 'Synthetic evidence' });
  const review = await agentPost('submit', { generation });
  await page.goto('/#/work/' + task.id);
  const path = '/api/tasks/' + task.id + '/review';
  const writes: unknown[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith(path)) writes.push(r.postDataJSON());
  });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('Send back').click();
  const reason = page.getByLabel('What needs changing?');
  await expect(reason).toBeFocused();
  await button('Cancel').click();
  await expect(button('Send back')).toBeFocused();
  await button('Send back').click();
  await expect(button('Approve')).toHaveCount(0);
  const confirm = button('Confirm Send back');
  const note = 'z'.repeat(1000);
  await reason.fill(note + 'x');
  await confirm.click();
  await expect(reason).toHaveAttribute('aria-invalid', 'true');
  expect(writes).toHaveLength(0);
  await reason.fill(note);
  await page.route(
    '**' + path,
    (route) =>
      route.fulfill({
        status: 409,
        json: { error: 'stale_version', message: 'Synthetic review conflict' },
      }),
    { times: 1 },
  );
  await confirm.click();
  await expect(page.locator('#status')).toHaveText('Synthetic review conflict');
  await expect(reason).toHaveValue(note);
  await expect(reason).toBeFocused();
  await confirm.click();
  await expect(page.getByText(note, { exact: true })).toBeVisible();
  const expected = {
    decision: 'return',
    version: review.version,
    evidenceRevision: review.evidenceRevision,
    reason: note,
  };
  expect(writes).toEqual([expected, expected]);
});

// Each retry test has its own synthetic room. Verify persisted API results rather than
// counting only what's drawn in the browser, and never log credential or receipt values.
async function retryRoom(page: Page, request: APIRequestContext, tag: string) {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const made = await request.post('/api/rooms', {
    headers: owner,
    data: { name: `Retry ${tag}`.slice(0, 40) },
  });
  expect(made.ok()).toBe(true);
  const { room } = await made.json();
  const path = `/api/rooms/${room.id}/messages`;
  const count = async (body: string) => {
    const response = await request.get(path, { headers: owner });
    expect(response.ok()).toBe(true);
    const { messages } = await response.json();
    return messages.filter((m: { body: string }) => m.body === body).length;
  };
  await page.goto(`/#/rooms/${room.id}`);
  await expect(page.getByLabel('Message', { exact: true })).toBeVisible();
  return { owner, path, count };
}

test('room message retry reuses a receipt after lost response and separates new sends', async ({
  page,
  request,
}, info) => {
  const { path, count } = await retryRoom(page, request, `post-${info.project.name}-${Date.now()}`);
  const draft = page.getByLabel('Message', { exact: true });
  const post = page.getByRole('button', { name: 'Post', exact: true });
  const requests: { key: string; replayed: boolean }[] = [];
  await page.route(`**${path}`, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    requests.push({
      key: route.request().headers()['idempotency-key'],
      replayed: response.headers()['idempotent-replayed'] === 'true',
    });
    // The real server commits first; only the browser's receipt of the answer fails.
    if ([1, 4, 6].includes(requests.length)) await route.abort('failed');
    else await route.fulfill({ response });
  });
  await draft.fill('Synthetic retry message');
  await post.click();
  await expect(post).toBeEnabled();
  const uncertainty = await page.locator('#status').textContent();
  await expect(draft).toHaveValue('Synthetic retry message');
  expect(await count('Synthetic retry message')).toBe(1);
  await post.click();
  await expect(draft).toHaveValue('');
  expect(typeof requests[0]?.key).toBe('string');
  expect(requests[1]?.key === requests[0]?.key).toBe(true);
  expect(requests[1]?.replayed).toBe(true);
  expect(await count('Synthetic retry message')).toBe(1);
  expect(uncertainty).toContain('Could not confirm');
  await expect(post).toBeEnabled();

  // This is an intentional new send, even though the text is the same.
  await draft.fill('Synthetic retry message');
  await post.click();
  await expect(draft).toHaveValue('');
  expect(requests[2]?.key === requests[1]?.key).toBe(false);
  expect(requests[2]?.replayed).toBe(false);
  expect(await count('Synthetic retry message')).toBe(2);
  await expect(post).toBeEnabled();

  // A changed draft is a new request. The old ambiguous send may already exist.
  await draft.fill('Synthetic possibly sent');
  await post.click();
  await expect(post).toBeEnabled();
  await expect(page.locator('#status')).toContainText('Changing');
  await draft.fill('Synthetic changed draft');
  await post.click();
  await expect(draft).toHaveValue('');
  expect(requests[4]?.key === requests[3]?.key).toBe(false);
  expect(requests[4]?.replayed).toBe(false);
  expect(await count('Synthetic possibly sent')).toBe(1);
  expect(await count('Synthetic changed draft')).toBe(1);
  await expect(post).toBeEnabled();

  // Same form, but the original receipt window has elapsed. Do not silently resubmit.
  await draft.fill('Synthetic old uncertain message');
  await post.click();
  await expect(post).toBeEnabled();
  await page.evaluate(() => {
    const now = Date.now;
    Date.now = () => now() + 7 * 24 * 60 * 60 * 1000;
  });
  await post.click();
  await expect(page.locator('#status')).toContainText('past the receipt window');
  await expect(draft).toHaveValue('Synthetic old uncertain message');
  expect(requests).toHaveLength(6);
  expect(await count('Synthetic old uncertain message')).toBe(1);
});

test('thread retry shares the same receipt logic and confirmed reply survives refresh failure', async ({
  page,
  request,
}, info) => {
  const { owner, path } = await retryRoom(
    page,
    request,
    `thread-${info.project.name}-${Date.now()}`,
  );
  const root = await request.post(path, { headers: owner, data: { body: 'Synthetic retry root' } });
  expect(root.ok()).toBe(true);
  const rootId = (await root.json()).message.id;
  const threadPath = `/api/messages/${rootId}/thread`;
  const count = async (body: string) => {
    const response = await request.get(threadPath, { headers: owner });
    expect(response.ok()).toBe(true);
    const { messages } = await response.json();
    return messages.filter((m: { body: string }) => m.body === body).length;
  };
  await page.reload();
  await page
    .getByRole('article')
    .filter({ hasText: 'Synthetic retry root' })
    .getByRole('button', { name: 'Reply', exact: true })
    .click();
  const draft = page.getByLabel('Reply', { exact: true });
  const reply = page.getByRole('button', { name: 'Reply', exact: true });
  const requests: { key: string; replayed: boolean }[] = [];
  await page.route(`**${path}`, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    requests.push({
      key: route.request().headers()['idempotency-key'],
      replayed: response.headers()['idempotent-replayed'] === 'true',
    });
    if (requests.length === 1) await route.abort('failed');
    else await route.fulfill({ response });
  });
  await draft.fill('Synthetic reply retry');
  await reply.click();
  await expect(reply).toBeEnabled();
  await expect(draft).toHaveValue('Synthetic reply retry');
  expect(await count('Synthetic reply retry')).toBe(1);
  await reply.click();
  await expect(draft).toHaveValue('');
  expect(typeof requests[0]?.key).toBe('string');
  expect(requests[1]?.key === requests[0]?.key).toBe(true);
  expect(requests[1]?.replayed).toBe(true);
  expect(await count('Synthetic reply retry')).toBe(1);
  await expect(reply).toBeEnabled();
  await expect(page.getByText('Synthetic reply retry', { exact: true })).toBeVisible();

  await page.route(`**${threadPath}`, (route) => route.abort('failed'), { times: 1 });
  await draft.fill('Synthetic confirmed reply');
  await reply.click();
  await expect(reply).toBeEnabled();
  // POST was confirmed, even though the thread refresh failed. Do not retain sent text.
  expect(await count('Synthetic confirmed reply')).toBe(1);
  await expect(draft).toHaveValue('');
  await expect(page.locator('#status')).toContainText('posted');
  await expect(page.locator('#status')).toContainText('refresh');
});

test('room composer keeps newer draft during delayed posting and refresh, with no second in-flight send', async ({
  page,
  request,
}, info) => {
  const { path, count } = await retryRoom(
    page,
    request,
    `typing-${info.project.name}-${Date.now()}`,
  );
  const draft = page.getByLabel('Message', { exact: true });
  const post = page.getByRole('button', { name: 'Post', exact: true });
  let posts = 0;
  let reading = false;
  let releasePost: () => void = () => {};
  let releaseRead: () => void = () => {};
  const postGate = new Promise<void>((resolve) => {
    releasePost = resolve;
  });
  const readGate = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  await page.route(`**${path}`, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    posts += 1;
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    await postGate;
    await route.fulfill({ response });
  });
  await page.route(`**${path}?*`, async (route) => {
    reading = true;
    const response = await route.fetch();
    await readGate;
    await route.fulfill({ response });
  });
  try {
    await draft.fill('Synthetic original draft');
    await post.click();
    await expect.poll(() => posts).toBe(1);
    await expect(post).toBeDisabled();
    // The composer stays editable while the response is pending.
    await expect(draft).toBeEditable();
    await draft.fill('Synthetic newer draft');
    // A second form submission (e.g. a competing keyboard activation) must be ignored.
    await draft.evaluate((input: HTMLTextAreaElement) => {
      input.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(posts).toBe(1);
    releasePost();
    await expect.poll(() => reading).toBe(true);
    await draft.fill('Synthetic latest draft');
    releaseRead();
    await expect(page.getByRole('log')).toContainText('Synthetic original draft');
    await expect(draft).toHaveValue('Synthetic latest draft');
    await expect(draft).toBeFocused();
    await expect(post).toBeEnabled();
    expect(posts).toBe(1);
    expect(await count('Synthetic original draft')).toBe(1);
    expect(await count('Synthetic newer draft')).toBe(0);
    expect(await count('Synthetic latest draft')).toBe(0);
  } finally {
    releasePost();
    releaseRead();
  }
});

test('late room post confirms server write but does not read or repaint the departed view', async ({
  page,
  request,
}, info) => {
  const { path, count } = await retryRoom(
    page,
    request,
    `leave-${info.project.name}-${Date.now()}`,
  );
  let posting = false;
  let readsAfterPost = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**${path}`, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    posting = true;
    await gate;
    await route.fulfill({ response });
  });
  page.on('request', (r) => {
    if (posting && r.method() === 'GET' && new URL(r.url()).pathname === path) readsAfterPost += 1;
  });
  try {
    await page.getByLabel('Message', { exact: true }).fill('Synthetic departed post');
    await page.getByRole('button', { name: 'Post', exact: true }).click();
    await expect.poll(() => posting).toBe(true);
    await page.getByRole('link', { name: 'People', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('People');
    release();
    await expect(page.locator('main')).not.toHaveAttribute('aria-busy', 'true');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('People');
    expect(readsAfterPost).toBe(0);
    expect(await count('Synthetic departed post')).toBe(1);
  } finally {
    release();
  }
});

// Synthetic People-view navigation races: confirm the actual POST before allowing its
// response back to the browser. Never inspect or print a pairing-code value.
async function peopleFixture(page: Page, request: APIRequestContext, tag: string) {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const displayName = `Nav peer ${tag}`.slice(0, 40);
  const handle = `nav-${tag}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .slice(0, 31);
  const response = await request.post('/api/agents', {
    headers: owner,
    data: { handle, displayName },
  });
  expect(response.ok()).toBe(true);
  const { agent } = await response.json();
  await page.goto('/#/people');
  const card = page.locator('.person-card').filter({ hasText: displayName });
  await expect(card).toBeVisible();
  return { agent, owner, card, displayName };
}

async function pausePeopleResponse(page: Page, path: string, failure = false) {
  let started = false;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    `**${path}`,
    async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      if (failure) {
        started = true;
        await gate;
        await route.fulfill({
          status: 409,
          json: { error: 'conflict', message: 'Synthetic People conflict' },
        });
        return;
      }
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      started = true;
      await gate;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  return { wait: () => expect.poll(() => started).toBe(true), release };
}

async function leavePeopleForWork(
  page: Page,
  deferred: { wait: () => Promise<void>; release: () => void },
) {
  await deferred.wait();
  await page.getByRole('link', { name: 'Work', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Work');
  deferred.release();
  await expect(page.locator('main')).not.toHaveAttribute('aria-busy', 'true');
}

test('late pairing response does not display a code on Work, but same-view pairing still displays', async ({
  page,
  request,
}, info) => {
  const { agent, card } = await peopleFixture(
    page,
    request,
    `pair-${info.project.name}-${Date.now()}`,
  );
  const deferred = await pausePeopleResponse(page, `/api/agents/${agent.id}/pairing-code`);
  try {
    await card.getByRole('button', { name: 'Pairing code', exact: true }).click();
    await leavePeopleForWork(page, deferred);
    // Count only, not the synthetic code content.
    await expect(page.locator('main .secret')).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Work');
    await page.getByRole('link', { name: 'People', exact: true }).click();
    await card.getByRole('button', { name: 'Pairing code', exact: true }).click();
    await expect(page.locator('main .secret')).toHaveCount(1);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('People');
  } finally {
    deferred.release();
  }
});

test('late People DM write is retained but never pulls navigation back to Rooms', async ({
  page,
  request,
}, info) => {
  const { agent, owner, displayName, card } = await peopleFixture(
    page,
    request,
    `dm-${info.project.name}-${Date.now()}`,
  );
  const deferred = await pausePeopleResponse(page, '/api/dms');
  try {
    await card.getByRole('button', { name: 'Message', exact: true }).click();
    await leavePeopleForWork(page, deferred);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Work');
    expect(new URL(page.url()).hash).toBe('#/work');
    const response = await request.get('/api/rooms', { headers: owner });
    expect(response.ok()).toBe(true);
    const { rooms } = await response.json();
    expect(
      rooms.some(
        (r: { kind: string; members: string[] }) => r.kind === 'dm' && r.members.includes(agent.id),
      ),
    ).toBe(true);
    await page.getByRole('link', { name: 'People', exact: true }).click();
    await card.getByRole('button', { name: 'Message', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Rooms');
    await expect(
      page.getByRole('heading', { name: `DM with ${displayName}`, exact: true }),
    ).toBeVisible();
  } finally {
    deferred.release();
  }
});

test('late People status write is retained without repainting a newer Work view', async ({
  page,
  request,
}, info) => {
  // Use a dedicated synthetic human account so parallel desktop/mobile status
  // changes do not hit the deliberate per-member one-minute limit.
  await signIn(page);
  const tag = `navstatus-${info.project.name}-${Date.now()}`.toLowerCase().slice(0, 31);
  const password = 'synthetic-navigation-password';
  const response = await page.request.post('/api/members', {
    headers: { 'x-commonroom': '1' },
    data: { handle: tag, displayName: tag, password },
  });
  expect(response.ok()).toBe(true);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.getByLabel('Handle').fill(tag);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  await page.goto('/#/people');
  const message = 'Synthetic committed status';
  const deferred = await pausePeopleResponse(page, '/api/me/status');
  try {
    await page.getByRole('textbox', { name: 'Your status', exact: true }).fill(message);
    await page.getByRole('button', { name: 'Save status', exact: true }).click();
    await leavePeopleForWork(page, deferred);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Work');
    expect(new URL(page.url()).hash).toBe('#/work');
    await expect(page.locator('#status')).not.toContainText('Status saved');
    const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
    const read = await request.get('/api/statuses', {
      headers: { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' },
    });
    expect(read.ok()).toBe(true);
    const { statuses } = await read.json();
    expect(Object.values(statuses).some((s) => (s as { text: string }).text === message)).toBe(
      true,
    );
    await page.getByRole('link', { name: 'People', exact: true }).click();
    await expect(page.getByRole('textbox', { name: 'Your status', exact: true })).toHaveValue(
      message,
    );
  } finally {
    deferred.release();
  }
});

test('stale People request error is not shown on Work, same-view error still explains failure', async ({
  page,
  request,
}, info) => {
  const { agent, card } = await peopleFixture(
    page,
    request,
    `error-${info.project.name}-${Date.now()}`,
  );
  const path = `/api/agents/${agent.id}/pairing-code`;
  const deferred = await pausePeopleResponse(page, path, true);
  try {
    await card.getByRole('button', { name: 'Pairing code', exact: true }).click();
    await leavePeopleForWork(page, deferred);
    await expect(page.locator('#status')).not.toContainText('Synthetic People conflict');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Work');
    await page.getByRole('link', { name: 'People', exact: true }).click();
    await page.route(
      `**${path}`,
      (route) =>
        route.fulfill({
          status: 409,
          json: { error: 'conflict', message: 'Synthetic People conflict' },
        }),
      { times: 1 },
    );
    await card.getByRole('button', { name: 'Pairing code', exact: true }).click();
    await expect(page.locator('#status')).toHaveText('Synthetic People conflict');
  } finally {
    deferred.release();
  }
});
