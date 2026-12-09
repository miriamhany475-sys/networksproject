// Tiny console logger with colours and a hook so the metrics dashboard can show the same lines.
const colours = { info: 36, ok: 32, warn: 33, error: 31, msg: 35, net: 34 };
const listeners = new Set();

function ts() {
  return new Date().toISOString().slice(11, 23);
}

export function log(level, area, text) {
  const line = `${ts()} [${area}] ${text}`;
  const c = colours[level] || 0;
  console.log(`\x1b[${c}m${line}\x1b[0m`);
  for (const fn of listeners) fn({ level, area, text, time: Date.now() });
}

export function onLog(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const logger = {
  info: (area, t) => log('info', area, t),
  ok: (area, t) => log('ok', area, t),
  warn: (area, t) => log('warn', area, t),
  error: (area, t) => log('error', area, t),
  msg: (area, t) => log('msg', area, t),
  net: (area, t) => log('net', area, t),
};
