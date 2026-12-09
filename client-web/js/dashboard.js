// Live server dashboard: subscribes to /api/metrics/stream (Server-Sent Events, 1 update/s).
const $ = (s) => document.querySelector(s);
const compact = (n) => (n == null ? '–' : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${(n / 1e3).toFixed(1)}K` : n.toLocaleString());
const bytes = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`);
const ago = (ts) => {
  const s = Math.round((Date.now() - ts) / 1000);
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 3600)}h ago`;
};
const NAMES = { wcp: 'WebSocket', hcp: 'HTTP+SSE', tcp: 'TCP', udp: 'UDP' };

// ---------- single-series line chart (2px line, 10% wash, end dot, hairline grid, hover tooltip)
function niceMax(v) {
  if (v <= 4) return 4;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= v);
}

function lineChart(box, points, unit) {
  const W = 600, H = 170, L = 34, R = 12, T = 10, B = 22;
  const max = niceMax(Math.max(1, ...points.map((p) => p.v)));
  const n = Math.max(points.length, 2);
  const x = (i) => L + (i * (W - L - R)) / (n - 1);
  const y = (v) => T + (1 - v / max) * (H - T - B);
  const ticks = [0, max / 2, max];
  const path = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join('');
  const area = points.length ? `${path}L${x(points.length - 1)},${y(0)}L${x(0)},${y(0)}Z` : '';
  const last = points[points.length - 1];
  box.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${unit} over the last minute">
      ${ticks.map((t) => `<line x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}" stroke="#e9edef" stroke-width="1"/>
        <text x="${L - 6}" y="${y(t) + 4}" text-anchor="end" font-size="11" fill="#667781">${compact(Math.round(t * 10) / 10)}</text>`).join('')}
      <text x="${L}" y="${H - 4}" font-size="11" fill="#667781">−60 s</text>
      <text x="${W - R}" y="${H - 4}" font-size="11" fill="#667781" text-anchor="end">now</text>
      <path d="${area}" fill="#d81b60" fill-opacity="0.1"/>
      <path d="${path}" fill="none" stroke="#d81b60" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
      ${last ? `<circle cx="${x(points.length - 1)}" cy="${y(last.v)}" r="4" fill="#d81b60" stroke="#fff" stroke-width="2" vector-effect="non-scaling-stroke"/>` : ''}
      <line class="cross" x1="0" x2="0" y1="${T}" y2="${y(0)}" stroke="#111b21" stroke-width="1" opacity="0" vector-effect="non-scaling-stroke"/>
      <rect x="${L}" y="0" width="${W - L - R}" height="${H}" fill="transparent"/>
    </svg>`;
  const svg = box.querySelector('svg');
  const cross = box.querySelector('.cross');
  let tip = box.querySelector('.tip');
  if (!tip) box.append((tip = Object.assign(document.createElement('div'), { className: 'tip' })));
  tip.style.display = 'none';
  svg.onmousemove = (e) => {
    const r = svg.getBoundingClientRect();
    const vx = ((e.clientX - r.left) / r.width) * W;
    const i = Math.max(0, Math.min(points.length - 1, Math.round(((vx - L) / (W - L - R)) * (n - 1))));
    const p = points[i];
    if (!p) return;
    cross.setAttribute('x1', x(i));
    cross.setAttribute('x2', x(i));
    cross.setAttribute('opacity', '0.35');
    tip.style.display = 'block';
    tip.style.left = `${(x(i) / W) * r.width}px`;
    tip.style.top = `${(y(p.v) / H) * r.height}px`;
    tip.textContent = `${new Date(p.t).toLocaleTimeString()} · ${compact(p.v)} ${unit}`;
  };
  svg.onmouseleave = () => {
    tip.style.display = 'none';
    cross.setAttribute('opacity', '0');
  };
}

// ---------- rendering
let qrUrl = null;
let lastEventCount = 0;

function render(s) {
  const byP = s.connectionsByProtocol;
  $('#t-conns').textContent = s.activeConnections;
  $('#t-conns-sub').textContent = Object.entries(byP).map(([k, v]) => `${NAMES[k]} ${v}`).join(' · ');
  $('#t-users').textContent = s.onlineUsers.length;
  $('#t-users-sub').textContent = s.onlineUsers.join(', ') || 'nobody yet';
  $('#t-mps').textContent = `${s.rates.msgsInPerSec} / ${s.rates.msgsOutPerSec}`;
  $('#t-mps-sub').textContent = 'in / out';
  $('#t-bps').textContent = bytes(s.rates.bytesInPerSec + s.rates.bytesOutPerSec);
  $('#t-bps-sub').textContent = `in ${bytes(s.rates.bytesInPerSec)} · out ${bytes(s.rates.bytesOutPerSec)}`;
  $('#t-rtt').textContent = s.avgRttMs == null ? '–' : `${s.avgRttMs.toFixed(1)} ms`;
  $('#t-proc').textContent = s.avgProcessingMs == null ? '–' : `${s.avgProcessingMs.toFixed(2)} ms`;
  $('#t-msgs').textContent = compact(s.counts.messages);
  $('#t-msgs-sub').textContent = `${s.counts.users} users · ${s.counts.groups} groups`;
  const up = s.uptimeSec;
  $('#t-up').textContent = up < 3600 ? `${Math.floor(up / 60)}m ${up % 60}s` : `${Math.floor(up / 3600)}h ${Math.floor((up % 3600) / 60)}m`;
  $('#t-up-sub').textContent = `${compact(s.totals.msgsIn)} frames in since start`;

  lineChart($('#c-conns'), s.history.map((h) => ({ t: h.t, v: h.conns })), 'connections');
  lineChart($('#c-mps'), s.history.map((h) => ({ t: h.t, v: h.msgsPerSec })), 'msg/s');

  const rows = s.sessions
    .sort((a, b) => a.user.localeCompare(b.user))
    .map((x) => `<tr><td>${esc(x.user)}</td><td><span class="proto ${x.protocol}">${NAMES[x.protocol]}</span></td><td>${esc(x.device)}</td><td>${esc(x.remote)}</td><td>${ago(x.since)}</td></tr>`);
  $('#sessions').innerHTML = rows.join('') || '<tr><td colspan="5" class="empty">No phones connected yet</td></tr>';

  const url = s.urls?.http?.[0];
  if (url && url !== qrUrl) {
    qrUrl = url;
    $('#qr').src = `/api/qr.svg?text=${encodeURIComponent(url)}`;
    $('#urls').innerHTML = s.urls.http.map((u) => `<b>${esc(u)}</b>`).join('<br>') + (s.urls.https.length ? `<div style="font-size:12px;margin-top:6px">secure: ${s.urls.https.map(esc).join(', ')}</div>` : '');
  }

  const log = $('#log');
  const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  const sig = s.events.length && s.events[s.events.length - 1].time + s.events.length;
  if (sig !== lastEventCount) {
    lastEventCount = sig;
    log.innerHTML = s.events
      .map((e) => `<div class="${e.level}">${new Date(e.time).toLocaleTimeString()} [${esc(e.area)}] ${esc(e.text)}</div>`)
      .join('');
    if (stick) log.scrollTop = log.scrollHeight;
  }
}

function esc(t) {
  return String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function connect() {
  const es = new EventSource('/api/metrics/stream');
  es.addEventListener('metrics', (ev) => {
    $('#live').className = 'live';
    $('#live').textContent = '● live';
    render(JSON.parse(ev.data));
  });
  es.onerror = () => {
    $('#live').className = 'live off';
    $('#live').textContent = 'server unreachable';
  };
}
connect();
