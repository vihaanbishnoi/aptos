/** Median and range per configuration from out/hot-sku.jsonl (see hot-sku.sh). */
import { readFileSync } from 'node:fs';
import { arg } from './util.js';
const labels = arg('label', '').split(',').filter(Boolean);
const runs = readFileSync('out/hot-sku.jsonl', 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  .filter((r) => !labels.length || labels.includes(r.label));
const groups = new Map<string, any[]>();
for (const r of runs) {
  const k = `${r.label} | ${r.mode} hot=${r.hot} nodes=${r.hot_nodes}${r.hot_units_left !== undefined && r.status['409'] ? ' scarce' : ''}`;
  groups.set(k, [...(groups.get(k) ?? []), r]);
}
const med = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const fmt = (xs: number[], d = 0) => `${med(xs).toFixed(d)} [${Math.min(...xs).toFixed(d)}-${Math.max(...xs).toFixed(d)}]`;
console.log('| run | n | req/s | p95 ms | p99 ms | lock waiters (mean) | rolled back | 409 contention |');
console.log('|---|---|---|---|---|---|---|---|');
for (const [k, rs] of groups) {
  console.log(`| ${k} | ${rs.length} | ${fmt(rs.map((r) => r.throughput))} | ${fmt(rs.map((r) => r.p95))} | ${fmt(rs.map((r) => r.p99))} | ${fmt(rs.map((r) => r.lock_waiters_mean), 1)} | ${fmt(rs.map((r) => r.rolled_back))} | ${fmt(rs.map((r) => r.contention_409 ?? 0))} |`);
}
