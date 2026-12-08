/**
 * Load script: N shoppers against BOTH replicas at once.
 *   - 65% reserve on one replica, then check out on the other
 *   - 25% inline checkout (reserve + pay in one call)
 *   - 10% reserve and abandon the cart (exercises expiry)
 * Clients behave like real ones: on a connection error / 5xx they retry with the
 * SAME Idempotency-Key (this is what makes kill -9 safe from the client's side).
 * Afterwards it replays a random sample of keys and requires identical responses.
 *
 *   tsx src/load.ts [--n 5000] [--concurrency 250] [--replay 500] [--targets http://localhost:3001,http://localhost:3002]
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { rng, arg, percentile, c } from './util.js';

const N = Number(arg('n', '5000'));
const CONC = Number(arg('concurrency', '250'));
const REPLAY = Number(arg('replay', '500'));
const TARGETS = arg('targets', 'http://localhost:3001,http://localhost:3002').split(',');
const SEED = Number(arg('seed', '7'));
const RUN = arg('run', `run${Date.now().toString(36)}`);
const r = rng(SEED);

interface Call { route: string; key: string; body: unknown; status: number; text: string; ms: number; retries: number }
const calls: Call[] = [];
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
let rr = 0;

async function post(route: string, key: string, body: unknown, prefer?: number): Promise<Call> {
  const t0 = performance.now();
  let retries = 0;
  let target = prefer ?? rr++;
  for (;;) {
    const base = TARGETS[target % TARGETS.length];
    try {
      const res = await fetch(`${base}${route}`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key },
        body: JSON.stringify(body), signal: AbortSignal.timeout(40000),
      });
      const text = await res.text();
      // 5xx (incl. 503 "first call still in progress") is retryable with the same key
      if (res.status >= 500 && retries < 12) { retries++; target++; await sleep(200 * retries); continue; }
      const call = { route, key, body, status: res.status, text, ms: performance.now() - t0, retries };
      calls.push(call);
      return call;
    } catch {
      target++; // connection refused / reset: that replica is down, fail over to the other one
      if (retries >= 12) {
        const call = { route, key, body, status: 0, text: '', ms: performance.now() - t0, retries };
        calls.push(call); return call;
      }
      retries++; await sleep(200 * retries);
    }
  }
}

async function main() {
  const skus: { sku: string; sellable: number }[] = await (await fetch(`${TARGETS[0]}/inventory/summary`)).json();
  // a handful of hot SKUs take most of the traffic, like a flash sale
  const weights = skus.map((_, i) => 1 / (i + 1) ** 0.8);
  const total = weights.reduce((a, b) => a + b, 0);
  const pick = () => { let x = r() * total; for (let i = 0; i < skus.length; i++) { x -= weights[i]; if (x <= 0) return skus[i].sku; } return skus[0].sku; };
  const cart = () => {
    const n = 1 + Math.floor(r() * 3), lines = new Map<string, number>();
    while (lines.size < n) lines.set(pick(), 1 + (r() < 0.2 ? 1 : 0));
    return { lines: [...lines].map(([sku, qty]) => ({ sku, qty })), destination: { x: Math.round(r() * 1000), y: Math.round(r() * 1000) } };
  };

  const plans = Array.from({ length: N }, (_, i) => ({ i, kind: r() < 0.65 ? 'two-step' : r() < 0.72 ? 'inline' : 'abandon', cart: cart() }));
  console.log(c.bold(`▶ ${N} shoppers, ${CONC} in flight, targets ${TARGETS.join(' + ')}`));
  const t0 = performance.now();
  let next = 0, done = 0;
  const progress = setInterval(() => process.stdout.write(`\r  ${done}/${N} done`), 500);

  async function worker() {
    while (next < plans.length) {
      const p = plans[next++];
      const id = `${RUN}-${p.i}`;
      if (p.kind === 'inline') {
        await post('/checkout', `co-${id}`, p.cart);
      } else {
        const res = await post('/reservations', `res-${id}`, p.cart, p.i);
        if (res.status === 201 && p.kind === 'two-step') {
          const rid = JSON.parse(res.text).reservation_id;
          await post('/checkout', `co-${id}`, { reservation_id: rid }, p.i + 1); // other replica
        }
      }
      done++;
    }
  }
  await Promise.all(Array.from({ length: CONC }, worker));
  clearInterval(progress);
  const secs = (performance.now() - t0) / 1000;

  const by = (route: string) => {
    const m = new Map<number, number>();
    for (const x of calls.filter((x) => x.route === route)) m.set(x.status, (m.get(x.status) ?? 0) + 1);
    return Object.fromEntries([...m].sort());
  };
  const co = calls.filter((x) => x.route === '/checkout');
  console.log(`\n\n${c.bold('Results')}  (${secs.toFixed(1)} s, ${(calls.length / secs).toFixed(0)} req/s)`);
  console.log('  /reservations  status counts:', by('/reservations'));
  console.log('  /checkout      status counts:', by('/checkout'), c.dim('201 confirmed · 202 payment unknown · 402 declined/failed · 409 out of stock'));
  console.log(`  checkout latency p50 ${percentile(co.map((x) => x.ms), 50).toFixed(0)} ms · p95 ${percentile(co.map((x) => x.ms), 95).toFixed(0)} ms · p99 ${percentile(co.map((x) => x.ms), 99).toFixed(0)} ms`);
  console.log(`  client retries (same key) after errors: ${calls.reduce((s, x) => s + x.retries, 0)}`);

  // --- idempotent replay check
  const replayable = calls.filter((x) => x.status > 0);
  const sample = Array.from({ length: Math.min(REPLAY, replayable.length) }, () => replayable[Math.floor(r() * replayable.length)]);
  let same = 0; const diffs: unknown[] = [];
  // Replays fail over like real clients: a replica may still be down after the chaos kill.
  const replay = async (x: Call, start: number) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(`${TARGETS[(start + attempt) % TARGETS.length]}${x.route}`, {
          method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': x.key }, body: JSON.stringify(x.body),
          signal: AbortSignal.timeout(40000),
        });
        if (res.status >= 500 && attempt < 15) { await sleep(300 * (attempt + 1)); continue; }
        return { status: res.status, text: await res.text() };
      } catch (e) {
        if (attempt >= 15) throw e;
        await sleep(300 * (attempt + 1));
      }
    }
  };
  await Promise.all(sample.map(async (x, i) => {
    const res = await replay(x, i + 1);
    if (res.status === x.status && res.text === x.text) same++;
    else diffs.push({ key: x.key, first: [x.status, x.text.slice(0, 120)], replay: [res.status, res.text.slice(0, 120)] });
  }));
  const ok = same === sample.length;
  console.log(`  replayed ${sample.length} random keys on the other replica: ${ok ? c.green(`${same} identical ✓`) : c.red(`${sample.length - same} differ ✗`)}`);
  if (!ok) console.log(diffs.slice(0, 5));

  mkdirSync(new URL('../out/', import.meta.url), { recursive: true });
  writeFileSync(new URL(`../out/${RUN}.json`, import.meta.url), JSON.stringify({
    run: RUN, n: N, seconds: secs, reservations: by('/reservations'), checkout: by('/checkout'),
    replay: { sampled: sample.length, identical: same },
    p95_ms: percentile(co.map((x) => x.ms), 95),
  }, null, 2));
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(2); });
