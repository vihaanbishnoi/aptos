/**
 * Mock payment provider (harness only).
 *
 *   POST /charges {key, amount_minor}
 *       15% -> 402 declined
 *        5% -> "timeout": responds only after TIMEOUT_DELAY_MS (longer than the
 *              engine's client timeout). Half were charged (response lost), half
 *              were not; some of those land LATE unless the key was cancelled first.
 *       rest -> 200 charged
 *     Idempotent on key: a repeat returns the recorded outcome, never a 2nd charge.
 *   POST /charges/:key/cancel   -> 'charged' if already charged, else tombstones the
 *                                 key ('cancelled') so it can never be charged later
 *   GET  /charges/:key
 *   GET  /ledger                -> every entry + totals (used by the invariant checker)
 *   POST /config {decline_rate, timeout_rate, timeout_delay_ms, force}
 *   POST /reset
 */
import http from 'node:http';

type Status = 'charged' | 'declined' | 'processing' | 'cancelled';
interface Entry { key: string; amount_minor: number; status: Status; attempts: number; at: string }

const cfg = {
  decline_rate: Number(process.env.DECLINE_RATE ?? 0.15),
  timeout_rate: Number(process.env.TIMEOUT_RATE ?? 0.05),
  timeout_delay_ms: Number(process.env.TIMEOUT_DELAY_MS ?? 3000),
  timeout_lands_rate: 0.5,
  force: null as null | 'charged' | 'declined' | 'timeout_charged' | 'timeout_not_charged',
};
const ledger = new Map<string, Entry>();
const stats = { requests: 0, cancels: 0, late_charges_blocked: 0, late_charges_landed: 0 };

const json = (res: http.ServerResponse, code: number, body: unknown) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const readBody = (req: http.IncomingMessage) => new Promise<any>((resolve) => {
  let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); } });
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const reply = (res: http.ServerResponse, e: Entry) =>
  json(res, e.status === 'charged' ? 200 : e.status === 'processing' ? 409 : 402, { key: e.key, status: e.status });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);

  if (req.method === 'POST' && url.pathname === '/charges') {
    stats.requests++;
    const { key, amount_minor } = await readBody(req);
    if (!key || !Number.isInteger(amount_minor)) return json(res, 400, { error: 'key and amount_minor required' });
    const existing = ledger.get(key);
    if (existing) { existing.attempts++; return reply(res, existing); }

    const roll = Math.random();
    const mode = cfg.force ?? (roll < cfg.decline_rate ? 'declined'
      : roll < cfg.decline_rate + cfg.timeout_rate ? (Math.random() < cfg.timeout_lands_rate ? 'timeout_charged' : 'timeout_not_charged')
      : 'charged');
    const e: Entry = { key, amount_minor, status: 'processing', attempts: 1, at: new Date().toISOString() };
    ledger.set(key, e);
    if (mode === 'charged' || mode === 'declined') { e.status = mode; return reply(res, e); }

    // A timeout hides one of three realities from the engine:
    //  - charged, but the response was lost        (reconcile must say 'charged')
    //  - never reached the provider's books        (reconcile must say 'not charged')
    //  - still in flight and lands LATE            (reconcile must fence it off)
    if (mode === 'timeout_charged') e.status = 'charged';
    const late = mode === 'timeout_not_charged' && Math.random() < 0.4;
    await sleep(cfg.timeout_delay_ms);
    if (mode === 'timeout_not_charged') {
      if (e.status === 'cancelled') stats.late_charges_blocked++;
      else if (late) { e.status = 'charged'; stats.late_charges_landed++; }
      else ledger.delete(key);
    }
    return json(res, 504, { status: 'gateway_timeout' });
  }

  if (req.method === 'POST' && parts[0] === 'charges' && parts[2] === 'cancel') {
    stats.cancels++;
    const key = decodeURIComponent(parts[1]);
    const e = ledger.get(key);
    if (e && (e.status === 'charged' || e.status === 'declined' || e.status === 'cancelled')) return json(res, 200, { key, status: e.status });
    if (e) { e.status = 'cancelled'; return json(res, 200, { key, status: 'cancelled' }); }
    ledger.set(key, { key, amount_minor: 0, status: 'cancelled', attempts: 0, at: new Date().toISOString() });
    return json(res, 200, { key, status: 'cancelled' });
  }

  // harness self-test only: plant or remove a ledger entry, to prove the checker catches money errors
  if (req.method === 'POST' && parts[0] === 'debug' && parts[1] === 'ledger') {
    const { key, amount_minor, status, remove } = await readBody(req);
    if (remove) ledger.delete(key);
    else ledger.set(key, { key, amount_minor, status, attempts: 1, at: new Date().toISOString() });
    return json(res, 200, { ok: true });
  }

  if (req.method === 'GET' && parts[0] === 'charges' && parts[1]) {
    const e = ledger.get(decodeURIComponent(parts[1]));
    return e ? json(res, 200, e) : json(res, 404, { status: 'not_found' });
  }

  if (req.method === 'GET' && url.pathname === '/ledger') {
    const entries = [...ledger.values()];
    const charged = entries.filter((e) => e.status === 'charged');
    return json(res, 200, {
      entries, stats,
      totals: {
        charged_count: charged.length,
        charged_minor: charged.reduce((s, e) => s + e.amount_minor, 0),
        declined: entries.filter((e) => e.status === 'declined').length,
        cancelled: entries.filter((e) => e.status === 'cancelled').length,
        processing: entries.filter((e) => e.status === 'processing').length,
      },
    });
  }

  if (req.method === 'POST' && url.pathname === '/config') {
    Object.assign(cfg, await readBody(req));
    return json(res, 200, cfg);
  }
  if (req.method === 'POST' && url.pathname === '/reset') {
    ledger.clear(); Object.assign(stats, { requests: 0, cancels: 0, late_charges_blocked: 0, late_charges_landed: 0 });
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/health') return json(res, 200, { ok: true });
  json(res, 404, { error: 'not found' });
});

const port = Number(process.env.PORT ?? 4000);
server.listen(port, () => console.log(`mock payment provider on :${port}`, cfg));
