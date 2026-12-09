// Tiny DOM helpers.
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v; // textContent: message text is never parsed as HTML
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'style') node.style.cssText = v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c);
  return node;
}

// Muted avatar colours (like WhatsApp's default avatars), picked from the name so they stay stable.
const PALETTE = ['#8e7cc3', '#6c9bd2', '#4fa59a', '#c27c8e', '#d08a5c', '#7a8ea0', '#a3739c', '#5e9e6e'];

export function colorFor(name) {
  let h = 0;
  for (const ch of name || '?') h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

/** Round avatar: the first letter of the name, or a group icon. */
export function avatar(name, { small = false, groupIcon = null } = {}) {
  const node = el('span', { class: `avatar${small ? ' small' : ''}`, style: `--av:${groupIcon ? '#a3a9ad' : colorFor(name)}` });
  if (groupIcon) node.append(groupIcon);
  else node.textContent = [...(name || '?')][0];
  return node;
}

let toastTimer;
export function toast(text, ms = 2600) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}

export function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/** Chat-list style: time today, "Yesterday", otherwise a short date. */
export function fmtListTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return fmtTime(ts);
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { day: '2-digit', month: '2-digit', year: '2-digit' });
}

export function fmtDay(ts) {
  const d = new Date(ts);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return 'Today';
  const y = new Date(today);
  y.setDate(today.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

export function openSheet(id) {
  $(id).classList.remove('hidden');
}
export function closeSheets() {
  $$('.sheet').forEach((s) => s.classList.add('hidden'));
}
