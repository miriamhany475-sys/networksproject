// WhatsApp-style palette with pink as the main colour (matches the web app).
export const C = {
  pink: '#d81b60',
  pinkDark: '#c2185b',
  pinkSoft: '#fce4ec',
  out: '#ffdbe7',
  in: '#ffffff',
  wall: '#f4ecee',
  panel: '#f0f2f5',
  line: '#e9edef',
  text: '#111b21',
  muted: '#667781',
  ok: '#1fa855',
  bad: '#d93025',
  notice: '#fff7d6',
};

const PALETTE = ['#8e7cc3', '#6c9bd2', '#4fa59a', '#c27c8e', '#d08a5c', '#7a8ea0', '#a3739c', '#5e9e6e'];

export function colorFor(name) {
  let h = 0;
  for (const ch of name || '?') h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

export function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export function fmtListTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return fmtTime(ts);
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { day: '2-digit', month: '2-digit', year: '2-digit' });
}
