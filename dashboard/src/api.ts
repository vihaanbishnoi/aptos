import { useEffect, useRef, useState } from 'react';

export interface Node { id: string; name: string; kind: 'warehouse' | 'store'; x_km: number; y_km: number }
export interface NodeStock { node_id: string; initial: number; reserved: number; sold: number; sellable: number; safety: number }
export interface SkuSummary { sku: string; name: string; price_minor: number; initial: number; safety: number; reserved: number; sold: number; available: number; sellable: number; nodes: number }
export interface OrderRow { id: string; state: string; amount_minor: number; created_at: string; updated_at: string; shipments: number }
export interface Stats {
  orders: { state: string; n: number; amount: number }[];
  stock: { initial: number; reserved: number; sold: number };
  holds: { status: string; n: number }[];
  shipments: { avg: number | null; split: number; n: number };
  hold_ttl_seconds: number;
}
export interface Savings {
  orders: number; compared: number; greedy_could_not_fill: number; beat_greedy: number;
  parcels: number; greedy_parcels: number; parcels_saved: number; km_saved: number;
  parcel_cost_minor: number; cost_saved_minor: number;
}
export interface Invariants { ok: boolean; checks: { name: string; ok: boolean }[]; at: string }
export interface Explain {
  order_id: string; status: string; destination: { x: number; y: number };
  chosen: { node: string; km: number; lines: { sku: string; qty: number }[]; reason: string }[];
  shipments: number; total_km: number; optimal: boolean; beat_greedy: boolean; search_expansions: number;
  candidates_considered: number; replans: number;
  greedy: { nodes: string[]; shipments: number; total_km: number } | null;
  nearest_rejected: { node: string; km: number; reason: string }[];
}
export interface OrderView {
  order_id: string; status: string; amount_minor: number; shipments: number;
  allocations: { sku: string; node_id: string; qty: number }[];
  history: { state: string; at: string; by: string; note: string | null }[];
}

export async function getJson<T>(path: string): Promise<T> {
  // a request stuck on a dead replica must not freeze the poller that sent it
  const res = await fetch(path, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`${res.status} ${path}`);
  return res.json();
}

/** Poll an endpoint; keeps the last good value when a request fails (e.g. a replica is being killed). */
export function usePoll<T>(path: string | null, everyMs: number): { data: T | null; error: boolean } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    if (!path) { setData(null); return; }
    let timer: number;
    const tick = async () => {
      try { const d = await getJson<T>(path); if (alive.current) { setData(d); setError(false); } }
      catch { if (alive.current) setError(true); }
      if (alive.current) timer = window.setTimeout(tick, everyMs);
    };
    tick();
    return () => { alive.current = false; clearTimeout(timer); };
  }, [path, everyMs]);
  return { data, error };
}

export const money = (minor: number) =>
  `$${(minor / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const int = (n: number) => Math.round(n).toLocaleString('en-US');

export const STATE_LABEL: Record<string, string> = {
  CONFIRMED: 'Confirmed',
  PAYMENT_UNKNOWN: 'Payment unknown',
  PAYMENT_DECLINED: 'Declined',
  PAYMENT_FAILED: 'Not charged',
  PAID: 'Paid, allocating',
  PAYMENT_PENDING: 'Charging card',
  RESERVATION_CONFIRMED: 'Stock held for checkout',
};

export function ago(iso: string, now: number) {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ago`;
}

/** Place one test order through the gateway with a fresh idempotency key. */
export async function placeOrder(skus: SkuSummary[]) {
  const inStock = skus.filter((s) => s.sellable > 0);
  const pool = inStock.length ? inStock : skus;
  const n = 1 + Math.floor(Math.random() * 3);
  const lines = [...pool].sort(() => Math.random() - 0.5).slice(0, n).map((s) => ({ sku: s.sku, qty: 1 }));
  const res = await fetch('/api/checkout', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': `ui-${crypto.randomUUID()}` },
    body: JSON.stringify({ lines, destination: { x: Math.round(Math.random() * 1000), y: Math.round(Math.random() * 1000) } }),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
