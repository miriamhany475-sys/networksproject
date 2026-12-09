// Rendering: turns the app state into DOM (WhatsApp-style layout). No networking here.
import { $, el, avatar, colorFor, fmtTime, fmtListTime, fmtDay } from './dom.js';
import { icon } from './icons.js';

const TICK = {
  pending: ['clock', 'pending', 'Waiting to be sent'],
  sent: ['check', 'sent', 'Stored on the server'],
  delivered: ['checks', 'delivered', 'Delivered to their phone'],
  failed: ['error', 'failed', 'Not sent'],
};

const lc = (s) => String(s).toLowerCase();
const isMine = (app, m) => lc(m.from) === lc(app.S.me.username);

function convAvatar(app, ck, small = false) {
  return ck.startsWith('g:') ? avatar(app.convTitle(ck), { small, groupIcon: icon('group') }) : avatar(app.convTitle(ck), { small });
}

function tickIcon(status, size = 16) {
  const t = TICK[status] || TICK.sent;
  const span = el('span', { class: `tick ${t[1]}`, title: t[2] });
  span.append(icon(t[0], size));
  return span;
}

// ------------------------------------------------------------------ chat list
function chatRow(app, ck) {
  const { S } = app;
  const m = app.lastMessage(ck);
  const unread = S.unread[ck] || 0;
  const isGroup = ck.startsWith('g:');

  const preview = el('div', { class: 'preview' });
  if (m) {
    if (isMine(app, m)) preview.append(tickIcon(m.status, 16));
    const who = isMine(app, m) ? '' : isGroup ? `${m.from}: ` : '';
    preview.append(el('span', { text: who + app.displayText(m).replace(/\s+/g, ' ') }));
  } else if (isGroup) {
    preview.append(el('span', { text: 'Group created' }));
  } else if (app.isOnline(ck.slice(3))) {
    preview.append(el('span', { class: 'online', text: 'online' }));
  } else {
    preview.append(el('span', { text: 'Tap to start chatting' }));
  }

  return el(
    'li',
    { class: `row${S.active === ck ? ' active' : ''}${unread ? ' unread' : ''}`, onclick: () => app.openConv(ck), 'data-ck': ck },
    convAvatar(app, ck),
    el(
      'div',
      { class: 'meta' },
      el('div', { class: 'top' }, el('span', { class: 'name', text: app.convTitle(ck) }), m ? el('span', { class: 'time', text: fmtListTime(m.ts) }) : null),
      el('div', { class: 'bottom' }, preview, unread ? el('span', { class: 'badge' }, String(unread)) : null)
    )
  );
}

export function renderLists(app) {
  const { S } = app;
  const me = lc(S.me.username);
  const q = (S.query || '').trim().toLowerCase();
  const filter = S.filter || 'all';

  let keys = [
    ...[...S.groups.values()].map((g) => `g:${g.id}`),
    ...[...S.users.values()].filter((u) => lc(u.username) !== me).map((u) => `dm:${lc(u.username)}`),
  ];
  if (filter === 'groups') keys = keys.filter((k) => k.startsWith('g:'));
  if (filter === 'unread') keys = keys.filter((k) => (S.unread[k] || 0) > 0);
  if (q) keys = keys.filter((k) => app.convTitle(k).toLowerCase().includes(q));

  const withMsgs = keys.filter((k) => app.lastMessage(k)).sort((a, b) => app.lastMessage(b).ts - app.lastMessage(a).ts);
  const without = keys
    .filter((k) => !app.lastMessage(k))
    .sort((a, b) => Number(app.isOnline(b.slice(3))) - Number(app.isOnline(a.slice(3))) || app.convTitle(a).localeCompare(app.convTitle(b)));

  const items = withMsgs.map((k) => chatRow(app, k));
  if (without.length) {
    if (withMsgs.length) items.push(el('li', { class: 'list-label', text: 'Contacts' }));
    items.push(...without.map((k) => chatRow(app, k)));
  }
  if (!items.length) {
    const msg = q ? 'No chats found' : filter === 'unread' ? 'No unread chats' : filter === 'groups' ? 'No groups yet. Use the new group button above.' : 'Nobody else has signed up yet.';
    items.push(el('li', { class: 'empty-list', text: msg }));
  }
  $('#chat-list').replaceChildren(...items);

  const total = Object.values(S.unread).reduce((a, b) => a + b, 0);
  document.title = total ? `(${total}) CSEN 503 Chat` : 'CSEN 503 Chat';
}

export function renderMe(app) {
  const node = avatar(app.S.me.username, { small: true });
  node.id = 'me-avatar';
  $('#me-avatar').replaceWith(node);
  renderConnPill(app);
}

export function renderConnPill(app) {
  const st = app.S.status;
  const proto = app.S.transport?.name === 'hcp' ? 'HTTP + SSE' : 'WebSocket';
  $('#conn-state').textContent = st === 'online' ? `${app.S.me.username} · online · ${proto}` : st === 'connecting' ? 'connecting…' : 'offline · waiting for network';
}

// ------------------------------------------------------------------ chat header
export function renderChatHeader(app) {
  const { S } = app;
  const chat = $('#chat');
  if (!S.active) {
    chat.classList.add('empty');
    return;
  }
  chat.classList.remove('empty');
  const ck = S.active;
  const av = convAvatar(app, ck, true);
  av.id = 'chat-avatar';
  $('#chat-avatar').replaceWith(av);
  $('#chat-name').textContent = app.convTitle(ck);

  let sub;
  if (ck.startsWith('g:')) {
    const g = S.groups.get(Number(ck.slice(2)));
    sub = g ? g.members.map((n) => (lc(n) === lc(S.me.username) ? 'You' : n)).join(', ') : '';
  } else {
    sub = app.isOnline(ck.slice(3)) ? 'online' : 'offline';
    if (app.p2pOn(ck)) sub += ' · direct (P2P) mode';
  }
  $('#chat-sub').textContent = sub;

  const e2e = $('#toggle-e2e');
  const on = app.e2eOn(ck);
  e2e.classList.toggle('on', on);
  e2e.title = on ? 'End-to-end encryption is on (tap to turn off)' : 'End-to-end encryption is off (tap to turn on)';
  e2e.replaceChildren(icon(on ? 'lock' : 'lockOpen'));
  const p2p = $('#toggle-p2p');
  p2p.classList.toggle('hidden', ck.startsWith('g:'));
  p2p.classList.toggle('on', app.p2pOn(ck));
  p2p.title = app.p2pOn(ck) ? 'P2P on: messages go directly to the other phone' : 'P2P off: messages go through the server';
}

export function renderP2PBanner(app, text) {
  if (app.S.p2pNotice === text) return;
  app.S.p2pNotice = text;
  renderMessages(app);
}

// ------------------------------------------------------------------ messages
function notice(text, iconName, cls = '') {
  const span = el('span', {});
  if (iconName) span.append(icon(iconName, 14));
  span.append(el('span', { text }));
  return el('li', { class: `notice ${cls}` }, span);
}

function stampWidth(time, m, mine) {
  // Reserve room on the last text line so the time/ticks never overlap the text.
  return Math.ceil(time.length * 6.4) + 10 + (mine ? 20 : 0) + (m.enc ? 15 : 0) + (m.p2p ? 30 : 0);
}

export function renderMessages(app) {
  const { S } = app;
  const list = $('#messages');
  if (!S.active) {
    list.replaceChildren();
    return;
  }
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 120;
  const msgs = S.store.convs[S.active] || [];
  const isGroup = S.active.startsWith('g:');
  const items = [];

  items.push(
    app.e2eOn(S.active)
      ? notice('Messages you send in this chat are end-to-end encrypted. The server only sees ciphertext.', 'lock')
      : notice('End-to-end encryption is off for this chat. New messages are sent as plain text.', 'lockOpen')
  );

  let lastDay = '';
  let lastFrom = null;
  for (const m of msgs) {
    const day = fmtDay(m.ts);
    if (day !== lastDay) {
      items.push(el('li', { class: 'day' }, el('span', { text: day })));
      lastDay = day;
      lastFrom = null;
    }
    const mine = isMine(app, m);
    const first = lastFrom !== lc(m.from);
    lastFrom = lc(m.from);
    const time = fmtTime(m.ts);

    const stamp = el('span', { class: 'stamp' });
    if (m.enc) stamp.append(icon('lock', 11, 'lock-mini'));
    if (m.p2p) stamp.append(el('span', { class: 'tag', title: 'Sent directly phone-to-phone' }, 'P2P'));
    stamp.append(el('span', { text: time }));
    if (mine) stamp.append(tickIcon(m.status, 16));

    const bubble = el(
      'div',
      { class: 'bubble' },
      isGroup && !mine && first ? el('div', { class: 'from', text: m.from, style: `--sender:${colorFor(m.from)}` }) : null,
      el('span', { class: 'text', text: app.displayText(m) }),
      el('span', { class: 'spacer', style: `width:${stampWidth(time, m, mine)}px` }),
      stamp
    );
    items.push(
      el('li', { class: `msg${mine ? ' mine' : ''}${first ? ' first tail' : ''}${m.status === 'failed' ? ' failed' : ''}`, 'data-id': m.id || '', 'data-cmid': m.cmid }, bubble)
    );
  }

  if (S.p2pNotice && !isGroup && app.p2pOn(S.active)) items.push(notice(S.p2pNotice, 'p2p', 'p2p'));

  list.replaceChildren(...items);
  if (nearBottom || S.forceScroll) list.scrollTop = list.scrollHeight;
  S.forceScroll = false;
}

// ------------------------------------------------------------------ dialogs
export function renderSettings(app) {
  const { S } = app;
  document.querySelectorAll('input[name=proto]').forEach((r) => (r.checked = r.value === S.transport.name));
  const t = S.transport;
  const rows = [
    ['Protocol', t.name === 'wcp' ? 'A · WCP/1 over WebSocket' : 'B · HCP/1 over HTTP + Server-Sent Events'],
    ['Server', location.host],
    ['Status', S.status],
    ['Session id', t.sid || '–'],
    ['Last round trip', t.rtt == null ? '–' : `${t.rtt} ms`],
    ['Sync cursor', String(S.store.cursor)],
    ['Waiting to send', String(S.store.outbox.length)],
    ['Secure page', window.isSecureContext ? 'yes (https)' : 'no (http)'],
  ];
  $('#conn-info').replaceChildren(...rows.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })]));
  $('#fingerprint').textContent = S.me.pubB64.match(/.{1,4}/g).join(' ');
}

export function renderGroupPicker(app) {
  const me = lc(app.S.me.username);
  const users = [...app.S.users.values()].filter((u) => lc(u.username) !== me).sort((a, b) => a.username.localeCompare(b.username));
  $('#group-members').replaceChildren(
    ...users.map((u) => el('li', {}, el('label', {}, avatar(u.username, { small: true }), el('span', { style: 'flex:1', text: u.username }), el('input', { type: 'checkbox', value: u.username }))))
  );
}

export function renderBench(app) {
  const peers = [...app.S.users.values()].filter((u) => lc(u.username) !== lc(app.S.me.username));
  const sel = $('#bench-peer');
  const keep = sel.value;
  sel.replaceChildren(...peers.map((u) => el('option', { value: u.username }, `${u.username}${u.online ? ' (online)' : ''}`)));
  if (keep) sel.value = keep;
  $('#bench-table tbody').replaceChildren(
    ...app.bench.results.map((r) => el('tr', {}, ...[r.proto, r.mode, r.size, r.enc, r.note, r.n, r.lost, r.min, r.avg, r.p50, r.p95, r.max].map((v) => el('td', { text: String(v) }))))
  );
}
