// BatchCam connection statistics and problem reports.
// POST /api/batchcam  — from the app: {attempts:[…], scans:[…]} or {kind:"report", text, …}
// GET  /api/batchcam?key=<BATCHCAM_ADMIN_KEY>  — aggregated statistics + latest reports (for /batchcam/stats.html)
// Storage: private Vercel Blob store "batchcam-stats" connected to the project (OIDC: BLOB_STORE_ID + VERCEL_OIDC_TOKEN).
import { put, list, get } from '@vercel/blob';
import { randomUUID } from 'node:crypto';

const MAX = 3_000_000;   // a forced send carries the last hour of the connection journal

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'POST') {
    const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {});
    if (raw.length > MAX) return res.status(413).json({ ok: false });
    let body; try { body = JSON.parse(raw); } catch { return res.status(400).json({ ok: false }); }
    const kind = body.kind === 'report' ? 'reports' : 'stats';
    if (kind === 'stats' && !Array.isArray(body.attempts)) return res.status(400).json({ ok: false });
    const day = new Date().toISOString().slice(0, 10);
    await put(`batchcam/${kind}/${day}/${randomUUID()}.json`, JSON.stringify({ ...body, received: new Date().toISOString() }),
      { access: 'private', contentType: 'application/json', addRandomSuffix: false });
    return res.status(200).json({ ok: true });
  }
  if (req.method === 'GET') {
    if (!process.env.BATCHCAM_ADMIN_KEY || req.query.key !== process.env.BATCHCAM_ADMIN_KEY) return res.status(401).json({ ok: false });
    const days = Math.min(90, Number(req.query.days) || 30);
    const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
    const read = async (prefix, limit) => {
      const out = []; let cursor;
      do {
        const r = await list({ prefix, cursor, limit: 1000 });
        out.push(...r.blobs); cursor = r.cursor;
      } while (cursor && out.length < 5000);
      const recent = out.filter(b => b.pathname.split('/')[2] >= since)
        .sort((a, b) => b.uploadedAt - a.uploadedAt).slice(0, limit);
      return Promise.all(recent.map(async b => {
        try { const r = await get(b.pathname, { access: 'private' }); return r?.stream ? JSON.parse(await new Response(r.stream).text()) : null; }
        catch { return null; }
      }));
    };
    const [stats0, reports] = await Promise.all([read('batchcam/stats/', 800), read('batchcam/reports/', 100)]);
    // In-progress setups are sent again under the same id: keep only the newest copy of each attempt.
    const seen = new Set();
    const stats = stats0.filter(Boolean).sort((a, b) => String(b.received).localeCompare(String(a.received)))
      .map(s => ({ ...s, attempts: (s.attempts || []).filter(a => !a.id || (seen.has(a.id) ? false : (seen.add(a.id), true))) }));
    if (req.query.raw) {      // newest attempts with their full step logs, for debugging one device
      const out = [];
      for (const st of stats) { if (!st) continue; for (const a of st.attempts || []) out.push({ app: st.app, ios: st.ios, received: st.received, ...a }); }
      out.sort((a, b) => String(b.started).localeCompare(String(a.started)));
      return res.status(200).json({ ok: true, attempts: out.slice(0, Number(req.query.raw) || 20) });
    }
    const rows = {};
    const fails = {};
    const installs = new Set();
    // Setup funnel (kind "setup"): how far each pass through the connection guide got, per brand + method.
    const ORDER = ['guide.open','ble.scan','ble.found','ble.connect','ble.paired','ble.confirmed','ble.wifi_creds','qr.scanned','wifi.join',
      'wifi.joined','wifi.wait','scan.start','scan.found','camera.found','connect.start','connect.handshake','connect.session','connected','picture','rec'];
    const funnel = {}; const drops = {}; const recent = [];
    for (const s of stats) {
      if (!s) continue;
      installs.add(s.install);
      for (const a of s.attempts || []) {
        if (a.kind === 'journal') continue;      // full log sent from Settings: read it with ?raw=N, not counted
        if (a.kind === 'setup') {
          const fk = `${a.brand} · ${a.method}`;
          const f = funnel[fk] ||= { brand: a.brand, method: a.method, sessions: 0, connected: 0, stages: {}, stoppedAt: {} };
          f.sessions++; if (a.result === 'connected') f.connected++;
          const reached = new Set((a.steps || []).filter(x => x.ok).map(x => x.step));
          if (a.lastCheck) reached.add(a.lastCheck);
          const last = ORDER.indexOf(a.lastCheck);
          ORDER.forEach((st, i) => { if (reached.has(st) || (last >= 0 && i <= last && f.stages[st] !== undefined)) f.stages[st] = (f.stages[st] || 0) + (reached.has(st) ? 1 : 0); });
          if (a.result !== 'connected') {
            const lastFail = (a.steps || []).filter(x => !x.ok).map(x => x.step).pop();
            const where = (a.lastCheck || '?') + (lastFail ? ' ✗ ' + lastFail : '');
            f.stoppedAt[where] = (f.stoppedAt[where] || 0) + 1;
          }
          if (recent.length < 40) recent.push({ at: a.started, brand: a.brand, method: a.method, result: a.result, furthest: a.lastCheck, seconds: a.seconds, app: s.app, ios: s.ios, steps: a.steps });
          continue;
        }
        if (a.kind === 'drop') {
          const dk = [a.brand, a.model, a.transport].join(' · ');
          const d = drops[dk] ||= { brand: a.brand, model: a.model, transport: a.transport, n: 0, seconds: 0, last: {} };
          d.n++; d.seconds += a.seconds || 0;
          const st = (a.steps || []).filter(x => !x.ok).map(x => x.step).pop() || a.lastCheck || '?';
          d.last[st] = (d.last[st] || 0) + 1;
          continue;
        }
        const k = [a.brand, a.model, a.transport].join(' · ');
        const r = rows[k] ||= { brand: a.brand, model: a.model, transport: a.transport, method: a.method, ok: 0, fail: 0, abandoned: 0, seconds: 0, ios: {}, app: {} };
        r[a.result === 'ok' ? 'ok' : a.result === 'fail' ? 'fail' : 'abandoned']++;
        if (a.result === 'ok') r.seconds += a.seconds || 0;
        r.ios[s.ios] = (r.ios[s.ios] || 0) + 1; r.app[s.app] = (r.app[s.app] || 0) + 1;
        if (a.result === 'fail') {
          const step = (a.steps || []).filter(x => !x.ok && x.step !== 'check').map(x => x.step).pop() || a.lastCheck || '?';
          const fk = k + ' → ' + step;
          fails[fk] = (fails[fk] || 0) + 1;
        }
      }
    }
    const table = Object.values(rows).map(r => ({ ...r, avgSeconds: r.ok ? Math.round(r.seconds / r.ok * 10) / 10 : null }))
      .sort((a, b) => (b.ok + b.fail) - (a.ok + a.fail));
    const topFails = Object.entries(fails).sort((a, b) => b[1] - a[1]).slice(0, 50).map(([k, n]) => ({ where: k, n }));
    const funnels = Object.values(funnel).sort((a, b) => b.sessions - a.sessions)
      .map(f => ({ ...f, stages: ORDER.filter(st => f.stages[st]).map(st => ({ stage: st, n: f.stages[st] })),
                   stoppedAt: Object.entries(f.stoppedAt).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([where, n]) => ({ where, n })) }));
    const dropTable = Object.values(drops).sort((a, b) => b.n - a.n)
      .map(d => ({ ...d, avgSeconds: Math.round(d.seconds / d.n), last: Object.entries(d.last).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([step, n]) => ({ step, n })) }));
    return res.status(200).json({ ok: true, days, installs: installs.size, table, topFails, funnels, drops: dropTable, recent,
      reports: reports.filter(Boolean).map(r => ({ received: r.received, brand: r.brand, model: r.model, transport: r.transport, text: r.text })) });
  }
  return res.status(405).json({ ok: false });
}
