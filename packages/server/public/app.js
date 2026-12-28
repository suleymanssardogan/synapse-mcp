'use strict';
// All team content is written with textContent only: it comes from agents and is untrusted.
const $ = (id) => document.getElementById(id);
let token = sessionStorage.getItem('synapse-token');
let me;
let data;
let stream;
let timer;
let workspace;
let selectedRepo;
let navigation = 0;
let sheetRequest = 0;
let clientFocus;
let inboxScope = 'mine';
let seenNotices;

function el(tag, attrs = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'onclick') node.addEventListener('click', v);
    else node.setAttribute(k, v);
  }
  node.append(...kids.filter((k) => k !== null && k !== undefined && k !== false));
  return node;
}
const empty = (text) => el('p', { class: 'empty' }, text);
const fill = (id, nodes, fallback) => $(id).replaceChildren(...(nodes.length ? nodes : [empty(fallback)]));

const repoPrefix = () => selectedRepo ? `/repos/${encodeURIComponent(selectedRepo)}` : '';

async function request(prefix, path, options = {}) {
  const res = await fetch(`${prefix}/api/v1${path}`, {
    ...options,
    headers: {
      authorization: `Bearer ${token}`,
      ...(options.body ? { 'content-type': 'application/json' } : {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.message || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return body;
}
const api = (path, options) => request(repoPrefix(), path, options);

function showGate(message = '') {
  navigation++;
  stream?.abort();
  clearInterval(timer);
  sessionStorage.removeItem('synapse-token');
  workspace = undefined;
  selectedRepo = undefined;
  inboxScope = 'mine';
  seenNotices = undefined;
  $('main').inert = false;
  $('team-btn').disabled = false;
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  $('app').hidden = true;
  $('gate').hidden = false;
  $('gate-error').textContent = message;
}

async function start() {
  const page = ++navigation;
  try {
    workspace = await request('', '/workspace').catch((err) => {
      if (err.status === 404) return;
      throw err;
    });
    const lastRepo = workspace && sessionStorage.getItem(`synapse-repo-${workspace.workspaceId}`);
    if (workspace && !workspace.repos.length) throw new Error('Ask the workspace admin to grant access to a repository.');
    selectedRepo = workspace?.repos.find((repo) => repo.id === lastRepo)?.id ?? workspace?.repos[0]?.id;
    me = await api('/me');
    await refresh();
  } catch (err) {
    if (page === navigation) showGate(err.status === 401 ? 'That key was not accepted. Check it and try again.' : err.message);
    return;
  }
  if (page !== navigation) return;
  sessionStorage.setItem('synapse-token', token);
  $('gate').hidden = true;
  $('app').hidden = false;
  $('project').textContent = workspace?.name ?? me.projectId;
  $('team-btn').hidden = me.role !== 'admin';
  $('inbox-tab').hidden = !workspace;
  $('clients-tab').hidden = !workspace;
  $('notifications-tab').hidden = !workspace || !me.personal;
  $('blocked-tab').hidden = !workspace;
  showView('now');
  listen();
  timer = setInterval(safeRefresh, 15000); // leases expire without an event
}

async function refresh() {
  const page = navigation;
  const [overview, updatedWorkspace] = await Promise.all([
    api('/overview'), workspace && request('', '/workspace'),
  ]);
  if (page !== navigation) return;
  data = overview;
  workspace = updatedWorkspace;
  render();
  if (!$('view-inbox').hidden) await refreshInbox();
  if (!$('view-clients').hidden) await refreshClients();
  if (!$('view-blocked').hidden) await Promise.all([refreshBlockedWork(), refreshWeeklyHotspots()]);
  if (workspace && me.personal) await refreshNotifications();
}

async function refreshNotifications() {
  const page = navigation;
  try {
    const result = await request('', '/workspace/notifications');
    if (page !== navigation) return;
    const notices = [
      ...result.priority.map((item) => [item.key, `${item.repo} · ${item.title}`]),
      ...result.events.map((item) => [`event:${item.repo}:${item.seq}`, `${item.repo} · ${item.summary}`]),
      ...result.digests.map((item) => [`digest:${item.repo}:${item.day}`, `${item.repo} · Daily digest is ready`]),
    ];
    const newNotices = seenNotices ? notices.filter(([key]) => !seenNotices.has(key)) : notices.slice(0, result.priority.length);
    seenNotices = new Set(notices.map(([key]) => key));
    for (const [, message] of newNotices.slice(0, 3)) {
      const toast = el('div', { class: 'toast' }, message);
      $('toasts').append(toast);
      setTimeout(() => toast.remove(), 6000);
    }
    if ($('view-notifications').hidden) return;
    const preferences = el('div', {}, el('h2', {}, 'Repository preferences'), ...result.preferences.map(({ repo, mode }) => {
      const status = el('small', { class: 'error', role: 'status' });
      const select = el('select', { class: 'chip', 'aria-label': `${repo} notifications` },
        el('option', { value: 'instant' }, 'Instant'), el('option', { value: 'daily' }, 'Daily digest'));
      select.value = mode;
      select.addEventListener('change', async () => {
        try {
          await request('', '/workspace/notification-preferences', { method: 'PUT', body: JSON.stringify({ repo, mode: select.value }) });
          await refreshNotifications();
        } catch (err) { select.value = mode; status.textContent = err.message; }
      });
      return el('p', { class: 'notice-setting' }, el('strong', {}, repo), select, status);
    }));
    const priority = result.priority.map((item) => el('button', { class: 'inbox-item', onclick: () => item.handoffId
      ? openHandoff({ id: item.handoffId, title: item.title, repo: item.repo })
      : showImpact(item.file, `/repos/${encodeURIComponent(item.repo)}`) },
    el('strong', {}, item.title), el('span', { class: 'soft' }, item.offerUntil ? `${item.repo} · until ${time(item.offerUntil)}` : item.repo)));
    const events = result.events.map((item) => el('div', { class: 'card' }, el('strong', {}, item.repo), item.summary,
      el('time', { class: 'soft', datetime: item.timestamp }, new Date(item.timestamp).toLocaleString())));
    const actionText = { 'wip.claimed': 'work claims', 'wip.released': 'releases', 'guard.warned': 'overlap warnings',
      'handoff.created': 'handoffs', 'handoff.taken': 'handoffs taken', 'handoff.updated': 'handoff updates',
      'contract.proposed': 'contract proposals', 'approval.approve': 'approvals', 'approval.reject': 'rejections' };
    const digests = result.digests.map((item) => el('div', { class: 'card' }, el('strong', {}, `${item.repo} · ${item.day}`),
      item.counts.map(({ action, count }) => `${count} ${actionText[action] ?? action}`).join(' · ')));
    fill('notifications', [el('h2', {}, 'Priority'), ...(priority.length ? priority : [empty('No priority items.')]),
      el('h2', {}, 'Instant activity'), ...(events.length ? events : [empty('No recent activity.')]),
      el('h2', {}, 'Daily digests'), ...(digests.length ? digests : [empty('No activity in the last completed day.')]), preferences], '');
  } catch (err) {
    if (page === navigation && !$('view-notifications').hidden) fill('notifications', [], err.message);
  }
}

async function refreshInbox() {
  const page = navigation;
  try {
    const inbox = await request('', '/workspace/inbox');
    if (page !== navigation || $('view-inbox').hidden) return;
    const mine = inbox.personal && inboxScope === 'mine';
    $('inbox-scope').hidden = !inbox.personal;
    $('inbox-mine').setAttribute('aria-pressed', String(mine));
    $('inbox-team').setAttribute('aria-pressed', String(!mine));
    const group = (title, items) => el('div', {}, el('h2', {}, title), ...items);
    const item = (title, detail, onclick) => el('button', { class: 'inbox-item', onclick },
      el('strong', {}, title), el('span', { class: 'soft' }, detail));
    const groups = [];
    const handoffs = mine ? inbox.handoffs.filter((handoff) => handoff.assignedToMe) : inbox.handoffs;
    if (handoffs.length) groups.push(group('Handoffs', handoffs.map((h) => item(h.title,
      `${h.fromRepo ? `${h.fromRepo} → ` : ''}${h.repo} · ${h.to}${h.waitingOnDependencies ? ' · Waiting for prerequisites' : ''}${h.pullRequestState ? ` · PR ${h.pullRequestState}` : ''}`, () => openHandoff(h)))));
    if (!mine && inbox.approvals.length) groups.push(group('Pending approvals', inbox.approvals.map((a) => item(a.title,
      `${a.repo} · ${a.kind}`, () => openReview(a)))));
    if (inbox.freed.length) groups.push(group('Files now free', inbox.freed.map((f) => item(f.file,
      `${f.repo} · ${time(f.notifiedAt)}`, () => showImpact(f.file, `/repos/${encodeURIComponent(f.repo)}`)))));
    if (inbox.queue?.length) groups.unshift(group('File queue', inbox.queue.map((entry) => item(entry.file,
      `${entry.repo} · ${entry.offerUntil ? `Your turn until ${time(entry.offerUntil)}` : `Position ${entry.position}`}`,
      () => showImpact(entry.file, `/repos/${encodeURIComponent(entry.repo)}`)))));
    fill('inbox', groups, mine ? 'No open handoffs assigned to you or files ready for you.' : 'No open handoffs, pending approvals, or freed files.');
  } catch (err) {
    if (page === navigation) fill('inbox', [], err.message);
  }
}

async function openReview(item) {
  await chooseRepo(item.repo);
  if (selectedRepo !== item.repo) return;
  showView('review');
  $(`approval-${item.id}`)?.focus();
}

async function refreshBlockedWork() {
  const page = navigation;
  try {
    const work = await request('', '/workspace/blocked-work');
    if (page !== navigation || $('view-blocked').hidden) return;
    const item = (title, row, reason, action, onclick) => el('button', { class: 'inbox-item', onclick },
      el('strong', {}, title), el('span', { class: 'soft' }, `${row.repo} · ${reason} · ${action}`),
      el('time', { class: 'soft', datetime: row.since }, new Date(row.since).toLocaleString()));
    const section = (title, items) => items.length ? [el('h2', {}, title), ...items] : [];
    fill('blocked-work', [
      ...section('File queues', work.queues.map((row) => item(row.file, row, `${row.waiting} waiting`, 'Open file details',
        () => showImpact(row.file, `/repos/${encodeURIComponent(row.repo)}`)))),
      ...section('Pending reviews', work.approvals.map((row) => item(row.title, row, 'Awaiting approval', 'Open review', () => openReview(row)))),
      ...section('Quiet handoffs', work.handoffs.map((row) => item(row.title, row,
        row.assignee ? `${row.assignee} · No recent update` : 'No recent update', 'Open handoff', () => openHandoff(row)))),
      ...section('Prerequisites', (work.dependencies ?? []).map((row) =>
        item(row.title, row, 'Waiting on another handoff', 'Open handoff', () => openHandoff(row)))),
    ], 'No long waits or stale work.');
  } catch (err) {
    if (page === navigation && !$('view-blocked').hidden) fill('blocked-work', [], err.message);
  }
}

async function refreshWeeklyHotspots() {
  const page = navigation;
  try {
    const report = await request('', '/workspace/weekly-hotspots');
    if (page !== navigation || $('view-blocked').hidden) return;
    const duration = (seconds) => seconds < 60 ? `${seconds} sec`
      : seconds < 3600 ? `${Math.round(seconds / 60)} min` : `${+(seconds / 3600).toFixed(1)} h`;
    const row = (entry, description) => el('button', { class: 'inbox-item',
      onclick: () => showImpact(entry.file, `/repos/${encodeURIComponent(entry.repo)}`) },
    el('strong', {}, entry.file), el('span', { class: 'soft' }, `${entry.repo} · ${description}`));
    fill('weekly-hotspots', [
      el('p', { class: 'soft' }, 'Overlap warnings and completed queues from the last 7 days, plus current queues.'),
      ...(report.overlaps.length ? [el('h3', {}, 'Repeated overlap warnings'), ...report.overlaps.map((entry) =>
        row(entry, `${entry.overlapWarnings} warnings`))] : []),
      ...(report.waits.length ? [el('h3', {}, 'Queue waits'), ...report.waits.map((entry) => row(entry, [
        entry.completedWaits ? `${entry.completedWaits} reserved · ${duration(entry.averageWaitSeconds)} average` : null,
        entry.waitingNow ? `${entry.waitingNow} waiting${entry.oldestCurrentWaitSeconds === null ? '' : ` · oldest ${duration(entry.oldestCurrentWaitSeconds)}`}` : null,
      ].filter(Boolean).join(' · ')))] : []),
      ...(!report.overlaps.length && !report.waits.length ? [empty('No repeated warnings or measured queue waits.')] : []),
    ], 'No weekly activity yet.');
  } catch (err) {
    if (page === navigation && !$('view-blocked').hidden) fill('weekly-hotspots', [], err.message);
  }
}

async function refreshClients() {
  const page = navigation;
  try {
    const [result, checkouts] = await Promise.all([
      request('', '/workspace/clients'), request('', '/workspace/checkout-setup'),
    ]);
    if (page !== navigation || $('view-clients').hidden) return;
    const names = { claude: 'Claude Code', copilot: 'GitHub Copilot', 'claude-compatible': 'Claude Code / Copilot shared hook',
      cursor: 'Cursor', codex: 'Codex', gemini: 'Gemini CLI', devin: 'Devin' };
    const events = { before: 'Before edit', after: 'After edit', end: 'Session ended' };
    const activeMembers = new Set(result.clients.map((client) => client.memberId));
    const withoutReport = result.members.filter((member) => !activeMembers.has(member));
    const focused = clientFocus && result.clients.filter((sample) => sample.repo === selectedRepo
      && sample.memberId === clientFocus.member && (clientFocus.tools.includes(sample.client) || sample.client === 'claude-compatible'
        && clientFocus.tools.some((tool) => tool === 'claude' || tool === 'copilot')));
    fill('clients', [
      ...checkouts.map((checkout) => el('article', { class: 'card' },
        el('strong', {}, `${checkout.member} · ${checkout.repo}`),
        el('span', {}, `MCP verified · ${checkout.tools.map((tool) => names[tool] ?? tool).join(', ')}`),
        el('span', { class: 'soft' }, checkout.firstHookAt
          ? `First edit hook · ${names[checkout.firstClient] ?? checkout.firstClient} · ${new Date(checkout.firstHookAt).toLocaleString()}`
          : 'Waiting for the first edit hook'),
        el('button', { class: 'chip', onclick: async () => {
          await chooseRepo(checkout.repo);
          clientFocus = checkout;
          await refreshClients();
        } }, 'View client activity'))),
      ...(focused ? [el('button', { class: 'chip', onclick: () => {
        clientFocus = undefined;
        void refreshClients();
      } }, 'Show all client activity'), ...(!focused.length ? [empty('This checkout has no matching activity yet.')] : [])] : []),
      ...(focused ?? result.clients).map((client) => {
        const date = new Date(client.lastSeenAt);
        const recent = Date.now() - date.getTime() <= 15 * 60_000;
        return el('article', { class: 'card' },
          el('strong', {}, `${client.memberId} · ${names[client.client] ?? client.client}`),
          el('span', {}, `${client.repo} · ${client.agentId} · ${client.strict ? 'Strict' : 'Advisory'}`),
          el('span', { class: 'soft' }, `${events[client.event]} · ${recent ? 'Recent report' : 'No recent report'} · `,
            el('time', { datetime: client.lastSeenAt }, date.toLocaleString())));
      }),
      ...(withoutReport.length ? [el('h2', {}, 'No hook received yet'), el('p', {}, withoutReport.join(', '))] : []),
    ], 'No client activity has reached the Hub yet.');
  } catch (err) {
    if (page === navigation) fill('clients', [], err.message);
  }
}
const safeRefresh = () =>
  refresh().catch((err) => {
    if (err.status === 401) showGate('Your key no longer works.');
    else if (err.status === 403 && workspace) void start();
    else setLink(false);
  });

function setLink(on) {
  $('link').className = on ? 'lamp on' : 'lamp';
  $('link').textContent = on ? 'live' : 'reconnecting';
}

// EventSource cannot send an Authorization header, so the stream is read with fetch.
async function listen() {
  stream = new AbortController();
  const { signal } = stream;
  while (!signal.aborted) {
    try {
      const endpoint = workspace ? '/api/v1/workspace/events' : `${repoPrefix()}/api/v1/events`;
      const res = await fetch(endpoint, { headers: { authorization: `Bearer ${token}` }, signal });
      if (!res.ok) throw new Error('stream refused');
      setLink(true);
      const reader = res.body.getReader();
      let pending;
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
        clearTimeout(pending);
        pending = setTimeout(safeRefresh, 150);
      }
    } catch {
      if (signal.aborted) return;
    }
    setLink(false);
    await new Promise((r) => setTimeout(r, 3000));
  }
}

const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const label = (name) => name.charAt(0).toLocaleUpperCase() + name.slice(1);
const list = (names) => new Intl.ListFormat('en').format(names.map(label));
const base = (file) => file.split('/').pop();
const fileChip = (file, hot, symbols) =>
  el('button', { class: hot ? 'file hot' : 'file', title: symbols ? `${file}: ${symbols.join(', ')}` : file, onclick: () => showImpact(file) }, base(file));

function render() {
  const hot = new Set(data.conflicts.map((c) => c.file));
  announce();
  renderRepositories();
  renderNow(hot);
  renderApprovals();
  renderBoard();
  renderMemory();
  renderMembers();
  $('n-review').textContent = data.pendingApprovals.length || '';
  movePill();
}

function renderRepositories() {
  $('repo-picker').hidden = !workspace;
  $('repo-summary').hidden = !workspace;
  if (!workspace) return;
  const select = $('repo-select');
  const ids = workspace.repos.map((repo) => repo.id);
  if ([...select.options].map((option) => option.value).join() !== ids.join()) {
    select.replaceChildren(...ids.map((id) => el('option', { value: id }, id)));
  }
  select.value = selectedRepo;
  $('repo-cards').replaceChildren(...workspace.repos.map((repo) => el('button', {
    class: 'repo-card', 'aria-pressed': String(repo.id === selectedRepo), onclick: () => chooseRepo(repo.id),
  }, el('strong', {}, repo.id), el('span', {},
    `${repo.activeClaims} active · ${repo.conflicts} overlaps · ${repo.pendingApprovals} to review`,
  ))));
}

async function chooseRepo(id) {
  if (id === selectedRepo || !workspace?.repos.some((repo) => repo.id === id)) return;
  const page = ++navigation;
  stream?.abort();
  selectedRepo = id;
  sessionStorage.setItem(`synapse-repo-${workspace.workspaceId}`, id);
  known = undefined;
  knownFree = undefined;
  setLink(false);
  $('main').inert = true;
  $('team-btn').disabled = true;
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  try {
    const selected = await api('/me');
    if (page !== navigation) return;
    me = selected;
    await refresh();
    if (page === navigation) listen();
  } catch (err) {
    if (page === navigation) showGate(err.message);
  } finally {
    if (page === navigation) {
      $('main').inert = false;
      $('team-btn').disabled = false;
    }
  }
}

function headline() {
  const [first, ...rest] = data.conflicts;
  if (first) return `${list(first.members)} are both editing ${base(first.file)}${rest.length ? `, plus ${rest.length} more` : ''}.`;
  const busy = new Set(data.activeWips.map((w) => w.memberId)).size;
  if (!busy) return 'Nobody is editing right now.';
  return `${busy} ${busy === 1 ? 'person is' : 'people are'} working, with no overlaps.`;
}

// The guard claims file by file; show one block per agent and branch.
function byBranch(wips) {
  const groups = new Map();
  for (const w of wips) {
    const key = `${w.agentId} ${w.branch}`;
    const g = groups.get(key);
    if (!g) groups.set(key, { ...w, files: [...w.files] });
    else {
      g.files = [...new Set([...g.files, ...w.files])];
      g.symbols = { ...g.symbols, ...w.symbols };
      if (w.expiresAt > g.expiresAt) g.expiresAt = w.expiresAt;
      // A described intent says more than the guard's generic one.
      if (g.intent.startsWith('Editing on ')) g.intent = w.intent;
    }
  }
  return [...groups.values()];
}
function remaining(iso) {
  const minutes = Math.max(1, Math.round((new Date(iso) - Date.now()) / 60000));
  return minutes < 90 ? `held for ${minutes} more min` : `held until ${time(iso)}`;
}

// Announce a collision once, when it first appears.
let known;
let knownFree;
function announce() {
  const now = new Set(data.conflicts.map((c) => `${c.file}|${c.members.join()}`));
  if (known && !me.personal) {
    for (const c of data.conflicts.filter((c) => !known.has(`${c.file}|${c.members.join()}`))) {
      const toast = el('div', { class: 'toast' }, `${list(c.members)} just overlapped on ${base(c.file)}`);
      $('toasts').append(toast);
      setTimeout(() => toast.remove(), 6000);
    }
  }
  known = now;

  const freed = new Set(data.waits.filter((w) => w.notifiedAt).map((w) => `${w.file}|${w.memberId}`));
  if (knownFree) {
    for (const w of data.waits.filter((w) => w.notifiedAt && !knownFree.has(`${w.file}|${w.memberId}`))) {
      const toast = el('div', { class: 'toast' }, `${base(w.file)} is free for ${label(w.memberId)}`);
      $('toasts').append(toast);
      setTimeout(() => toast.remove(), 6000);
    }
  }
  knownFree = freed;
}

function renderNow(hot) {
  $('headline').textContent = headline();
  const waiting = data.pendingApprovals.length;
  $('subline').textContent = waiting
    ? `${waiting} ${waiting === 1 ? 'change is' : 'changes are'} waiting for review.`
    : 'Nothing is waiting for review.';

  $('conflicts').replaceChildren(...data.conflicts.map((c) =>
    el('div', { class: 'card conflict' },
      el('div', {}, el('b', {}, c.symbols.length ? `${c.file}: ${c.symbols.join(', ')}` : c.file), el('div', { class: 'soft' }, `Talk to each other before merging: ${list(c.members)}`)),
      el('button', { class: 'chip', onclick: () => showImpact(c.file) }, 'Resolve overlap'))));

  const people = [...new Set([...data.activeWips.map((w) => w.memberId), ...data.activeSessions.map((s) => s.memberId), ...data.members.map((m) => m.name)])];
  fill('people', people.map((name) => {
    const wips = data.activeWips.filter((w) => w.memberId === name);
    const online = data.activeSessions.some((s) => s.memberId === name);
    const agents = [...new Set(wips.map((w) => w.agentId))].join(', ');
    return el('article', { class: wips.length ? 'person' : 'person idle' },
      el('div', { class: 'who' },
        el('span', { class: online ? 'avatar online' : 'avatar', 'aria-hidden': 'true' }, label(name).slice(0, 1)),
        el('div', {}, el('b', {}, label(name)), el('small', {}, agents || (online ? 'Connected, not editing' : 'Offline')))),
      ...byBranch(wips).map((w) => el('div', { class: 'work' },
        el('div', {}, w.intent),
        el('div', { class: 'files' }, ...w.files.map((f) => fileChip(f, hot.has(f), w.symbols?.[f]))),
        el('small', { class: 'soft' }, `${w.branch}, ${remaining(w.expiresAt)}`))),
      ...data.waits.filter((w) => w.memberId === name).map((w) =>
        el('small', { class: 'soft', title: w.file }, w.notifiedAt ? `${base(w.file)} is free now` : `Waiting for ${base(w.file)}`)));
  }), 'Nobody has joined yet. Use Invite to add a teammate.');

  const { warnings, decided, averageWaitMinutes } = data.stats;
  $('stats').textContent = [
    `${warnings} ${warnings === 1 ? 'overlap' : 'overlaps'} caught before an edit`,
    decided ? `reviews answered in ${averageWaitMinutes} min on average` : null,
  ].filter(Boolean).join(' · ');
  $('export').hidden = me.role !== 'admin';

  fill('log', [...data.deltaEvents].reverse().slice(0, 8).map((e) =>
    el('li', {}, el('time', {}, time(e.timestamp)), el('span', {}, e.summary))), 'No activity yet.');
}

async function showSheet(title, load, renderContent) {
  const lookup = ++sheetRequest;
  $('sheet-title').textContent = title;
  $('impact').replaceChildren(empty('Loading…'));
  if (!$('sheet').open) $('sheet').showModal();
  try {
    const result = await load();
    if (lookup === sheetRequest) $('impact').replaceChildren(...renderContent(result));
  } catch (err) {
    if (lookup === sheetRequest) $('impact').replaceChildren(el('p', { class: 'error' }, err.message));
  }
}

function showImpact(file, prefix = repoPrefix()) {
  const query = encodeURIComponent(file);
  return showSheet(file, () => Promise.all([
    request(prefix, `/graph/impact?kind=file&refId=${query}&depth=3`),
    request(prefix, `/conflict-resolution?file=${query}`),
  ]), ([res, resolution]) => [
    el('p', {}, resolution.holders.length
      ? 'Coordinate with the current holders before editing the same code.'
      : 'This file has no active holder. Check the latest branch and reserve the file before editing.'),
    ...resolution.holders.map((holder) => el('p', { class: 'soft' },
      `${holder.member} · ${holder.agent} · ${holder.branch} · ${holder.symbols.join(', ') || 'Whole file'} · until ${time(holder.expiresAt)}`)),
    resolution.lastEnding && el('p', { class: 'soft' },
      `${resolution.lastEnding.memberId} · ${resolution.lastEnding.branch} · ${resolution.lastEnding.reason} ${time(resolution.lastEnding.at)}`),
    ...resolution.merged.map((pr) => el('p', {}, el('a', { href: pr.url, target: '_blank', rel: 'noreferrer' }, `Merged PR · ${pr.headBranch}`))),
    workspace && resolution.continuation && el('button', { class: 'chip', onclick: () => openHandoff(resolution.continuation) },
      `Continuation · ${resolution.continuation.title}`),
    ...(me.personal ? [fileQueueControls(file, prefix)] : []),
    res.impacted.length
      ? el('ul', {}, ...res.impacted.map((i) => el('li', {}, el('span', {}, i.node.label), el('span', { class: 'badge' }, i.node.kind))))
      : empty('Nothing else is linked to this file yet.'),
  ]);
}

function fileQueueControls(file, prefix) {
  const status = el('p', { class: 'soft', role: 'status' });
  const run = async (path, method, summarize) => {
    try {
      const result = await request(prefix, path, { method, body: JSON.stringify({ file }) });
      status.textContent = summarize(result);
      if (!$('view-inbox').hidden) await refreshInbox();
    } catch (err) { status.textContent = err.message; }
  };
  return el('div', {}, el('div', { class: 'actions' },
    el('button', { class: 'chip', onclick: () => run('/file-queue', 'POST', (entry) => entry.offerUntil
      ? `Your turn until ${time(entry.offerUntil)}. Retry the strict edit to claim it.` : `Position ${entry.position}`) }, 'Join queue'),
    el('button', { class: 'chip', onclick: () => run('/file-queue', 'DELETE', () => 'Queue entry removed.') }, 'Leave queue'),
    el('button', { class: 'chip', onclick: () => run('/file-release', 'POST', (result) => result.changed ? 'File released.' : 'You do not hold this file.') }, 'Release my file')),
  status);
}

function openHandoff(item) {
  const prefix = `/repos/${encodeURIComponent(item.repo)}`;
  return showSheet(item.title, () => request(prefix, `/context/handoff/${encodeURIComponent(item.id)}`), (task) => [
    el('p', { class: 'soft' }, `${task.fromProjectId ? `${task.fromProjectId} → ` : ''}${item.repo} · ${task.assignee?.name ?? task.toAgentId ?? task.toRole}`),
    el('p', { class: 'soft' }, `${label(task.status.replaceAll('_', ' '))}${task.workBranch ? ` · ${task.workBranch}` : ''}`),
    el('p', {}, task.summary),
    ...(task.checkpoint ? [continuationCard(task.checkpoint)] : []),
    ...(task.checkpoint ? [checkpointHistory(task.id, prefix)] : []),
    ...(task.sourcePr ? [el('a', { href: task.sourcePr, rel: 'noreferrer', target: '_blank' }, 'Source pull request')] : []),
    ...handoffGitLinks(item, task, prefix),
    ...handoffDependencies(item, task, prefix),
    ...(task.dodChecklist.length && !(task.status === 'in_progress' && canWorkOnHandoff(task)) ? [el('ul', {}, ...task.dodChecklist.map((check) => el('li', {},
      check.item, el('span', { class: 'badge' }, check.verified ? 'Done' : 'Open'))))] : []),
    ...(canWorkOnHandoff(task) ? [handoffWork(item, task, prefix)] : []),
    ...(me.role === 'admin' && !['done', 'rejected'].includes(task.status) ? [assigneeEditor(item, task, prefix)] : []),
  ]);
}

function handoffGitLinks(item, task, prefix) {
  const pull = task.workPullRequest;
  const branch = pull?.headBranch ?? task.workBranch ?? task.checkpoint?.branch;
  const repo = pull ? pull.headRepo : task.githubRepo;
  const nodes = [];
  const link = (href, text) => el('a', { href, rel: 'noreferrer', target: '_blank' }, text);
  if (repo && branch) nodes.push(el('p', {}, link(`https://github.com/${repo}/tree/${encodeURIComponent(branch)}`, `Git branch · ${branch}`)));
  if (pull) {
    nodes.push(el('p', {}, link(pull.url, `Working pull request · ${label(pull.state)}`)));
    const remaining = task.dodChecklist.filter((item) => !item.verified);
    if (remaining.length) nodes.push(el('p', { class: 'soft' }, `Outstanding checks · ${remaining.map((item) => item.item).join(', ')}`));
  }
  if (!task.githubRepo || !branch || task.canWorkHere === false || (me.role !== 'admin' && (!me.personal || task.assignee?.id !== me.memberId))) return nodes;
  const field = el('input', { type: 'url', 'aria-label': 'Working pull request URL', placeholder: 'GitHub pull request URL', value: pull?.url ?? '' });
  const status = el('p', { class: 'error', role: 'status' });
  const button = el('button', { class: 'chip', onclick: async () => {
    if (!field.value.trim() || !field.checkValidity()) { field.focus(); return; }
    button.disabled = true;
    try {
      await request(prefix, `/handoffs/${encodeURIComponent(task.id)}/pull-request`, {
        method: 'PUT', body: JSON.stringify({ expectedVersion: task.version, url: field.value.trim() }),
      });
      if (button.isConnected && $('sheet').open) await openHandoff(item);
      await refreshInbox();
    } catch (err) { status.textContent = err.message; button.disabled = false; }
  } }, pull ? 'Refresh or change PR' : 'Link pull request');
  return [...nodes, el('div', {}, field, button, status)];
}

function continuationCard(card, title = 'Continuation card') {
  const listSection = (title, rows) => rows.length ? [el('h3', {}, title), el('ul', {}, ...rows.map((row) => el('li', {}, row)))] : [];
  return el('div', { class: 'card' }, title ? el('h3', {}, title) : null,
    el('p', { class: 'soft' }, `${card.savedBy}${card.branch ? ` · ${card.branch}` : ''} · ${new Date(card.savedAt).toLocaleString()}`),
    el('p', {}, el('strong', {}, 'Next step'), ` · ${card.nextStep}`),
    ...listSection('Decisions', card.decisions), ...listSection('Changed files', card.files),
    ...listSection('Reported tests', card.tests.map((test) => `${test.name} · ${test.result}`)));
}

function checkpointChanges(previous, current) {
  const changes = [];
  if (previous.branch !== current.branch) changes.push(`Branch · ${previous.branch ?? 'Unrecorded'} → ${current.branch ?? 'Unrecorded'}`);
  for (const decision of current.decisions) if (!previous.decisions.includes(decision)) changes.push(`Decision added · ${decision}`);
  for (const decision of previous.decisions) if (!current.decisions.includes(decision)) changes.push(`Decision removed · ${decision}`);
  const previousTests = new Map(previous.tests.map((test) => [test.name, test.result]));
  for (const test of current.tests) {
    const old = previousTests.get(test.name);
    if (old !== test.result) changes.push(`${test.name} · ${old ? `${old} → ` : ''}${test.result}`);
  }
  return changes;
}

function checkpointHistory(taskId, prefix) {
  const revisions = [];
  const content = el('div');
  const panel = el('details', {}, el('summary', {}, 'Continuation history'), content);
  let initialized = false;
  const load = async (before) => {
    const status = el('p', { class: 'soft', role: 'status' }, 'Loading revisions…');
    content.querySelector('.older-revisions')?.remove();
    content.append(status);
    try {
      const query = new URLSearchParams({ limit: '6' });
      if (before) query.set('before', before);
      const result = await request(prefix, `/handoffs/${encodeURIComponent(taskId)}/checkpoints?${query}`);
      if (!panel.isConnected) return;
      revisions.push(...result.revisions);
      const expanded = new Set([...content.querySelectorAll('details[open]')].map((row) => row.dataset.revision));
      content.replaceChildren(...revisions.map((entry, index) => {
        const card = entry.checkpoint;
        const previous = revisions[index + 1]?.checkpoint;
        const changes = previous ? checkpointChanges(previous, card) : [];
        const details = el('details', { 'data-revision': entry.revision },
          el('summary', {}, `${card.savedBy} · ${new Date(card.savedAt).toLocaleString()}${card.branch ? ` · ${card.branch}` : ''}`),
          ...(changes.length ? [el('ul', {}, ...changes.map((change) => el('li', {}, change)))] : []),
          continuationCard(card, ''));
        details.open = expanded.has(String(entry.revision));
        return details;
      }));
      if (!revisions.length) content.append(empty('No saved revisions.'));
      if (result.nextBefore) content.append(el('button', { class: 'chip older-revisions', onclick: () => load(result.nextBefore) }, 'Load older revisions'));
    } catch (err) {
      status.textContent = err.message;
      content.append(el('button', { class: 'chip older-revisions', onclick: () => { status.remove(); void load(before); } }, 'Retry'));
    }
  };
  panel.addEventListener('toggle', () => {
    if (!panel.open || initialized) return;
    initialized = true;
    void load();
  });
  return panel;
}

function canWorkOnHandoff(task) {
  return me.personal && task.canWorkHere !== false && !task.waitingOnDependencies && ((task.status === 'open' && !task.assignee && !task.toAgentId) ||
    (['open', 'in_progress'].includes(task.status) && task.assignee?.id === me.memberId));
}

function handoffDependencies(item, task, prefix) {
  const dependencies = task.dependencies ?? [];
  const canEdit = task.canWorkHere !== false && ['open', 'in_progress'].includes(task.status) &&
    (me.role === 'admin' || (me.personal && task.assignee?.id === me.memberId));
  if (!canEdit && !dependencies.length && !task.waitingOnDependencies) return [];
  const notice = el('p', { class: 'error', role: 'status' });
  const change = async (dependency, remove) => {
    try {
      await request(prefix, `/handoffs/${encodeURIComponent(task.id)}/dependency`, { method: 'PUT',
        body: JSON.stringify({ expectedVersion: task.version, prerequisiteRepo: dependency.projectId, prerequisiteId: dependency.id, remove }) });
      if ($('sheet').open && notice.isConnected) await openHandoff(item);
    } catch (err) { notice.textContent = err.message; }
  };
  const rows = dependencies.map((dependency) => el('li', {},
    el('button', { class: 'chip', onclick: () => openHandoff({ repo: dependency.projectId, id: dependency.id, title: dependency.title }) },
      `${dependency.projectId} · ${dependency.title}`),
    el('span', { class: 'soft' }, label(dependency.status.replaceAll('_', ' '))),
    canEdit ? el('button', { class: 'chip', onclick: () => change(dependency, true) }, 'Remove') : null));
  const editor = el('div', { class: 'actions' });
  if (canEdit) editor.append(el('button', { class: 'chip', onclick: async () => {
    try {
      const inbox = await request('', '/workspace/inbox');
      const items = inbox.handoffs.filter((candidate) => candidate.id !== task.id && !dependencies.some((dependency) => dependency.id === candidate.id));
      if (!items.length) { notice.textContent = 'No other open handoffs are available.'; return; }
      const select = el('select', { class: 'chip', 'aria-label': 'Prerequisite handoff' },
        ...items.map((candidate) => el('option', { value: candidate.id }, `${candidate.repo} · ${candidate.title}`)));
      editor.replaceChildren(select, el('button', { class: 'chip', onclick: () => {
        const selected = items.find((candidate) => candidate.id === select.value);
        if (selected) void change({ projectId: selected.repo, id: selected.id }, false);
      } }, 'Save prerequisite'));
    } catch (err) { notice.textContent = err.message; }
  } }, 'Add prerequisite'));
  return [el('div', {}, el('h3', {}, 'Prerequisites'),
    task.waitingOnDependencies ? el('p', { class: 'soft' }, 'Waiting for prerequisite handoffs to finish.') : null,
    rows.length ? el('ul', {}, ...rows) : null, editor, notice)];
}

function handoffWork(item, task, prefix) {
  const basePath = `/handoffs/${encodeURIComponent(task.id)}`;
  const status = el('p', { class: 'error', role: 'status' });
  const branch = el('input', { 'aria-label': 'Working branch', placeholder: 'Working branch', maxlength: '255', value: task.workBranch ?? '' });
  const actions = el('div', { class: 'actions' });
  const run = async (path, body) => {
    for (const button of actions.querySelectorAll('button')) button.disabled = true;
    try {
      await request(prefix, path, { method: 'PATCH', body: JSON.stringify({ expectedVersion: task.version, ...body }) });
      if (!$('sheet').open || !actions.isConnected) return;
      await openHandoff(item);
      await refreshInbox();
    } catch (err) {
      status.textContent = err.status === 409 ? 'The handoff changed. Reopen it and try again.' : err.message;
      for (const button of actions.querySelectorAll('button')) button.disabled = false;
    }
  };
  const checks = task.dodChecklist.map((check) => {
    const box = el('input', { type: 'checkbox' });
    box.checked = check.verified;
    return { box, node: el('label', { class: 'handoff-check' }, box, check.item) };
  });
  actions.append(el('button', { class: 'primary', onclick: () => {
    if (!branch.value.trim()) { branch.focus(); return; }
    void run(`${basePath}/work`, { change: { branch: branch.value.trim() } });
  } }, task.status === 'open' ? 'Take handoff' : 'Update branch'));
  if (task.status === 'in_progress') {
    if (checks.length) actions.append(el('button', { class: 'chip', onclick: () =>
      run(`${basePath}/work`, { change: { checks: checks.map(({ box }) => box.checked) } }) }, 'Save checklist'));
    actions.append(el('button', { class: 'chip', onclick: () => run(basePath, {
      actorId: me.name, status: 'done', dodChecklist: task.dodChecklist.map((check, i) => ({ ...check, verified: checks[i].box.checked })),
    }) }, 'Complete handoff'));
  }
  return el('div', {}, branch, ...(task.status === 'in_progress' ? checks.map(({ node }) => node) : []), actions, status);
}

function assigneeEditor(item, task, prefix) {
  const select = el('select', { class: 'chip', 'aria-label': 'Assignee' },
    el('option', { value: '' }, 'Unassigned'),
    ...data.members.map((member) => el('option', { value: member.id }, member.name)));
  select.value = data.members.some((member) => member.id === task.assignee?.id) ? task.assignee.id : '';
  const status = el('p', { class: 'error', role: 'status' });
  const save = el('button', { class: 'chip', onclick: async () => {
    save.disabled = true;
    try {
      await request(prefix, `/handoffs/${encodeURIComponent(item.id)}/assignee`, {
        method: 'PATCH', body: JSON.stringify({ memberId: select.value || null, expectedVersion: task.version }),
      });
      if (!$('sheet').open || !save.isConnected) return;
      await openHandoff(item);
      await refreshInbox();
    } catch (err) {
      status.textContent = err.status === 409 ? 'The handoff changed. Reopen it and try again.' : err.message;
      save.disabled = false;
    }
  } }, 'Save assignee');
  return el('div', {}, el('div', { class: 'actions' }, select, save), status);
}

async function decide(item, decision, reason) {
  try {
    await api(`/approvals/${item.id}/decide`, {
      method: 'POST',
      body: JSON.stringify({ targetKind: item.kind, decision, reviewer: me.name, reason: reason || undefined }),
    });
    await refresh();
  } catch (err) {
    window.alert(err.message);
  }
}

function detailOf(item) {
  const m = data.memory;
  if (item.kind === 'decision') return m.decisions.find((d) => d.id === item.id)?.decision;
  if (item.kind === 'contract') return m.contracts.find((c) => c.id === item.id)?.schema;
  return data.openHandoffs.find((h) => h.id === item.id)?.summary;
}

function renderApprovals() {
  // A live refresh must not wipe a reason someone is still typing.
  if (document.activeElement?.tagName === 'TEXTAREA') return;
  fill('approvals', data.pendingApprovals.map((item) => {
    const why = el('textarea', { rows: 2, placeholder: 'Why not? The agent will see this.', 'aria-label': 'Rejection reason' });
    why.hidden = true;
    return el('article', { class: 'card', id: `approval-${item.id}`, tabindex: '-1' },
      el('span', { class: item.breaking ? 'badge breaking' : 'badge' }, item.breaking ? `Breaking ${item.kind}` : label(item.kind)),
      el('h3', {}, item.title),
      el('div', { class: 'soft' }, `Proposed by ${item.proposedBy}`),
      el('pre', {}, detailOf(item) || 'No details provided.'),
      why,
      me.role === 'admin' || (me.canReviewContracts && item.kind === 'contract' && item.breaking)
        ? el('div', { class: 'actions' },
            el('button', { class: 'primary', onclick: () => decide(item, 'approve') }, 'Approve'),
            el('button', {
              class: 'chip',
              onclick: () => {
                if (why.hidden) { why.hidden = false; why.focus(); } else decide(item, 'reject', why.value.trim());
              },
            }, 'Reject'))
        : el('div', { class: 'soft' }, 'Waiting for an admin.'));
  }), 'Nothing to review. New proposals show up here.');
}

function renderBoard() {
  const all = [...data.openHandoffs, ...data.memory.handoffs.filter((h) => !data.openHandoffs.some((o) => o.id === h.id))];
  const cols = [['open', 'Waiting'], ['in_progress', 'In progress'], ['pending_approval', 'Needs sign-off'], ['done', 'Done']];
  $('board').replaceChildren(...cols.map(([status, title]) => {
    const items = all.filter((h) => h.status === status);
    return el('div', { class: 'col' }, el('h2', {}, `${title} · ${items.length}`),
      ...(items.length ? items.map((h) => el('article', {},
        selectedRepo ? el('button', { class: 'chip', onclick: () => openHandoff({ repo: selectedRepo, id: h.id, title: h.title }) }, h.title) : el('b', {}, h.title),
        el('div', { class: 'soft' }, `${label(h.fromMemberId)}${h.fromProjectId ? ` from ${h.fromProjectId}` : ''} to ${h.assignee?.name ?? h.toRole}`),
        el('p', {}, h.summary),
        h.dodChecklist.length ? el('small', { class: 'soft' }, `${h.dodChecklist.filter((d) => d.verified).length} of ${h.dodChecklist.length} checks done`) : null)) : [empty('Empty')]));
  }));
}

function renderMemory() {
  const q = $('search').value.trim().toLowerCase();
  const rows = [
    ...data.memory.decisions.map((d) => ['Decision', d.title, `${d.context}\n${d.decision}`]),
    ...data.memory.contracts.map((c) => ['Contract', `${c.name} ${c.contractVersion}`, c.schema]),
    ...data.memory.lessons.map((l) => ['Lesson', l.symptom, `Cause: ${l.rootCause}\nFix: ${l.resolution}`]),
  ].filter((r) => !q || r.join(' ').toLowerCase().includes(q));
  // Keep entries the reader opened from snapping shut on a live refresh.
  const open = new Set([...document.querySelectorAll('#memory details[open]')].map((d) => d.dataset.key));
  fill('memory', rows.map(([kind, title, body]) => {
    const key = `${kind}:${title}`;
    const node = el('details', { 'data-key': key },
      el('summary', {}, el('span', { class: 'badge' }, kind), ` ${title}`),
      el('p', {}, body));
    node.open = open.has(key);
    return node;
  }), q ? 'Nothing matches that search.' : 'Agents have not recorded anything yet.');
}

function renderMembers() {
  fill('members', data.members.map((m) =>
    el('li', {}, label(m.name), el('button', {
      class: 'chip',
      onclick: async () => {
        if (!window.confirm(`Remove ${m.name}? Their key stops working now.`)) return;
        await api(`/members/${m.id}`, { method: 'DELETE' }).catch((e) => window.alert(e.message));
        await safeRefresh();
      },
    }, 'Remove'))), 'No teammates yet.');
}

function showView(name) {
  for (const panel of document.querySelectorAll('[data-panel]')) panel.hidden = panel.dataset.panel !== name;
  for (const tab of document.querySelectorAll('#tabs [role=tab]')) tab.setAttribute('aria-selected', String(tab.dataset.view === name));
  movePill();
  if (name === 'inbox') void refreshInbox();
  if (name === 'clients') void refreshClients();
  if (name === 'notifications') void refreshNotifications();
  if (name === 'blocked') void Promise.all([refreshBlockedWork(), refreshWeeklyHotspots()]);
}
function movePill() {
  const tab = document.querySelector('#tabs [aria-selected=true]');
  if (!tab) return;
  $('pill').style.width = `${tab.offsetWidth}px`;
  $('pill').style.transform = `translateX(${tab.offsetLeft}px)`;
}

$('gate').addEventListener('submit', (e) => {
  e.preventDefault();
  token = $('token').value.trim();
  $('token').value = '';
  start();
});
$('leave').addEventListener('click', () => showGate());
$('repo-select').addEventListener('change', (e) => chooseRepo(e.target.value));
$('team-btn').addEventListener('click', () => $('team').showModal());
$('inbox-mine').addEventListener('click', () => { inboxScope = 'mine'; void refreshInbox(); });
$('inbox-team').addEventListener('click', () => { inboxScope = 'team'; void refreshInbox(); });
for (const button of document.querySelectorAll('[data-close]')) {
  button.addEventListener('click', () => button.closest('dialog').close());
}
for (const tab of document.querySelectorAll('#tabs [role=tab]')) {
  tab.addEventListener('click', () => showView(tab.dataset.view));
}
window.addEventListener('resize', movePill);
document.fonts?.ready.then(movePill);
$('export').addEventListener('click', async () => {
  try {
    const blob = new Blob([JSON.stringify(await api('/audit/export'), null, 2)], { type: 'application/json' });
    const link = el('a', { href: URL.createObjectURL(blob), download: `${me.projectId}-history.json` });
    link.click();
    URL.revokeObjectURL(link.href);
  } catch (err) {
    window.alert(err.message);
  }
});
$('search').addEventListener('input', () => renderMemory());
$('invite').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const res = await api('/invites', { method: 'POST', body: JSON.stringify({ name: $('invite-name').value.trim() }) });
    const local = ['127.0.0.1', 'localhost'].includes(location.hostname);
    const url = local ? 'http://<your-network-ip>:' + location.port : location.origin;
    const join = workspace ? `synapse workspace join "${url}" ${res.code}` : `synapse join ${url} ${res.code}`;
    const offersPackage = await fetch('/synapse.tgz', { method: 'HEAD' }).then((r) => r.ok, () => false);
    $('invite-out').textContent = offersPackage ? `npm install -g ${url}/synapse.tgz && ${join}` : join;
  } catch (err) {
    $('invite-out').textContent = err.message;
  }
});

if (token) start();
else showGate();
