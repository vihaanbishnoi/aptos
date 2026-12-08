import { useEffect, useRef, useState } from 'react';
import { Atlas } from './Atlas';
import {
  usePoll, getJson, money, int, ago, placeOrder, STATE_LABEL,
  type Node, type NodeStock, type SkuSummary, type OrderRow, type Stats, type Invariants, type Explain, type OrderView,
} from './api';

export function App() {
  const nodes = usePoll<Node[]>('/api/nodes', 60000).data ?? [];
  const nodeStock = usePoll<NodeStock[]>('/api/inventory/nodes', 1500).data ?? [];
  const skus = usePoll<SkuSummary[]>('/api/inventory/summary', 1500).data ?? [];
  const stats = usePoll<Stats>('/api/stats', 1000);
  const orders = usePoll<OrderRow[]>('/api/orders?limit=40', 1000).data ?? [];
  const inv = usePoll<Invariants>('/api/invariants', 3000);
  const r1 = usePoll<{ ok: boolean }>('/replica/api1', 2000);
  const r2 = usePoll<{ ok: boolean }>('/replica/api2', 2000);

  const [selected, setSelected] = useState<string | null>(null);
  const explain = usePoll<Explain>(selected ? `/api/orders/${selected}/allocation` : null, 3000).data;
  const view = usePoll<OrderView>(selected ? `/api/orders/${selected}` : null, 1500).data;
  const now = useNow();
  const pulses = usePulses(orders);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  // follow the newest order until the user picks one
  const [follow, setFollow] = useState(true);
  useEffect(() => {
    const first = orders.find((o) => o.state === 'CONFIRMED');
    if (follow && first && first.id !== selected) setSelected(first.id);
  }, [orders, follow, selected]);

  const send = async (count: number) => {
    setBusy(true);
    try {
      const results = await Promise.all(Array.from({ length: count }, () => placeOrder(skus)));
      const ok = results.filter((r) => r.status === 201).length;
      if (count === 1) {
        const r = results[0];
        setToast(r.status === 201 ? `Order confirmed, ${r.body.shipments} shipment${r.body.shipments > 1 ? 's' : ''}`
          : r.status === 409 ? 'Out of stock: nothing was held or charged'
          : r.status === 402 ? 'Payment declined, stock returned'
          : r.status === 202 ? 'Payment result unknown, reconciling' : `Request failed (${r.status})`);
        if (r.body.order_id) { setFollow(false); setSelected(r.body.order_id); }
      } else {
        setToast(`${ok} of ${count} orders confirmed`);
      }
    } finally {
      setBusy(false);
      window.setTimeout(() => setToast(null), 3500);
    }
  };

  const s = stats.data;
  const initial = s?.stock.initial ?? 0, sold = s?.stock.sold ?? 0, reserved = s?.stock.reserved ?? 0;
  const safety = skus.reduce((a, k) => a + k.safety, 0);
  const sellable = skus.reduce((a, k) => a + k.sellable, 0);
  const available = initial - sold - reserved;
  const count = (st: string) => s?.orders.find((o) => o.state === st)?.n ?? 0;
  const inFlight = ['RESERVATION_CONFIRMED', 'PAYMENT_PENDING', 'PAID'].reduce((a, st) => a + count(st), 0);
  const revenue = s?.orders.find((o) => o.state === 'CONFIRMED')?.amount ?? 0;
  const heldCarts = s?.holds.find((h) => h.status === 'HELD')?.n ?? 0;

  return (
    <div className="shell">
      <header className="top">
        <div className="brand">
          <h1>Flash sale control room</h1>
          <p>Reservation and allocation engine for 50 scarce SKUs across 5 warehouses and 200 stores</p>
        </div>
        <div className="status">
          <Replica name="api1" up={!!r1.data && !r1.error} />
          <Replica name="api2" up={!!r2.data && !r2.error} />
          <div className={`verdict ${inv.data ? (inv.data.ok ? 'good' : 'bad') : ''}`} role="status">
            {inv.data ? (inv.data.ok ? 'No oversell. Every unit accounted for.' : `Invariant broken: ${inv.data.checks.find((c) => !c.ok)?.name}`) : 'Checking invariants'}
          </div>
        </div>
      </header>

      <main className="grid">
        <section className="map-panel" aria-label="Fulfilment network">
          <div className="map-head">
            <h2>{explain ? <>Order <code>{explain.order_id.slice(0, 8)}</code> ships from {explain.chosen.map((c) => c.node).join(' + ')}</> : 'Fulfilment network'}</h2>
            {selected && (
              <button className="ghost" onClick={() => { setFollow(true); }}>{follow ? 'Following newest order' : 'Follow newest order'}</button>
            )}
          </div>
          <Atlas nodes={nodes} stock={nodeStock} explain={explain ?? null} pulses={pulses} />
        </section>

        <aside className="ledger">
          <section className="equation" aria-label="Unit equation">
            <h2>Every unit, accounted for</h2>
            <div className="eq">
              <Term n={sold} label="sold" cls="sold" /><span className="op">+</span>
              <Term n={reserved} label="held" cls="held" /><span className="op">+</span>
              <Term n={available} label="available" cls="avail" /><span className="op">=</span>
              <Term n={initial} label="initial" cls="init" />
            </div>
            <StackBar total={initial} parts={[
              { v: sold, cls: 'sold', label: 'Sold' }, { v: reserved, cls: 'held', label: 'Held in carts and checkouts' },
              { v: sellable, cls: 'avail', label: 'Sellable online' }, { v: safety, cls: 'safety', label: 'Safety stock, store use only' },
            ]} />
            <p className="note">{int(safety)} units are safety stock that online orders can never take. Unpaid holds return on their own after {Math.round((s?.hold_ttl_seconds ?? 300) / 60)} minutes.</p>
          </section>

          <section className="kpis" aria-label="Orders">
            <Kpi label="Confirmed" value={int(count('CONFIRMED'))} sub={money(revenue)} />
            <Kpi label="Carts holding stock" value={int(heldCarts)} sub={`${int(inFlight)} checking out`} />
            <Kpi label="Payment unknown" value={int(count('PAYMENT_UNKNOWN'))} sub="reconciling with provider" warn={count('PAYMENT_UNKNOWN') > 0} />
            <Kpi label="Declined or not charged" value={int(count('PAYMENT_DECLINED') + count('PAYMENT_FAILED'))} sub="stock returned" />
            <Kpi label="Shipments per order" value={s?.shipments.avg ? s.shipments.avg.toFixed(2) : '–'}
              sub={s?.shipments.n ? `${Math.round((100 * s.shipments.split) / s.shipments.n)}% split` : 'no orders yet'} />
          </section>

          <div className="actions">
            <button onClick={() => send(1)} disabled={busy || !skus.length}>Place a test order</button>
            <button className="secondary" onClick={() => send(25)} disabled={busy || !skus.length}>Send 25 orders at once</button>
            {toast && <span className="toast" role="status">{toast}</span>}
          </div>

          {selected && view ? (
            <Inspector view={view} explain={explain ?? null} now={now} onClose={() => { setSelected(null); setFollow(false); }} />
          ) : (
            <Feed orders={orders} now={now} onPick={(id) => { setFollow(false); setSelected(id); }} />
          )}
        </aside>

        <section className="skus" aria-label="Stock by SKU">
          <div className="section-head">
            <h2>Stock by SKU</h2>
            <p>Each bar is one SKU across every node: sold, held, sellable online, safety stock.</p>
          </div>
          <ol className="sku-grid">
            {skus.map((k) => (
              <li key={k.sku} className={k.sellable === 0 ? 'out' : ''}>
                <div className="sku-name"><span>{k.name}</span><span className="sku-left">{k.sellable === 0 ? 'Sold out online' : `${k.sellable} left`}</span></div>
                <StackBar total={k.initial} thin parts={[
                  { v: k.sold, cls: 'sold' }, { v: k.reserved, cls: 'held' }, { v: k.sellable, cls: 'avail' }, { v: k.safety, cls: 'safety' }]} />
              </li>
            ))}
          </ol>
        </section>

        <section className="checks" aria-label="Invariant checks">
          <div className="section-head">
            <h2>Live invariant checks</h2>
            <p>Recomputed every 3 seconds from the hold and allocation ledgers, not from the counters.</p>
          </div>
          <ul>
            {(inv.data?.checks ?? []).map((c) => (
              <li key={c.name} className={c.ok ? 'ok' : 'fail'}><span aria-hidden>{c.ok ? '✓' : '✕'}</span>{c.name}</li>
            ))}
          </ul>
        </section>
      </main>
    </div>
  );
}

function Replica({ name, up }: { name: string; up: boolean }) {
  return <div className={`replica ${up ? 'up' : 'down'}`}><span className="dot" />{name} {up ? 'serving' : 'down'}</div>;
}

function Term({ n, label, cls }: { n: number; label: string; cls: string }) {
  return <div className={`term ${cls}`}><span className="num">{int(n)}</span><span className="lbl">{label}</span></div>;
}

function Kpi({ label, value, sub, warn }: { label: string; value: string; sub: string; warn?: boolean }) {
  return <div className={`kpi${warn ? ' warn' : ''}`}><span className="kpi-v">{value}</span><span className="kpi-l">{label}</span><span className="kpi-s">{sub}</span></div>;
}

function StackBar({ total, parts, thin }: { total: number; parts: { v: number; cls: string; label?: string }[]; thin?: boolean }) {
  return (
    <div className={`stack${thin ? ' thin' : ''}`} role="img"
      aria-label={parts.map((p) => `${p.label ?? p.cls} ${p.v}`).join(', ')}>
      {parts.map((p) => p.v > 0 && (
        <span key={p.cls} className={`seg ${p.cls}`} style={{ flexGrow: p.v, flexBasis: 0 }} title={p.label ? `${p.label}: ${p.v}` : undefined} />
      ))}
      {total === 0 && <span className="seg empty" style={{ flexGrow: 1 }} />}
    </div>
  );
}

function Feed({ orders, now, onPick }: { orders: OrderRow[]; now: number; onPick: (id: string) => void }) {
  return (
    <section className="feed" aria-label="Latest orders">
      <h2>Latest orders</h2>
      {orders.length === 0 ? (
        <p className="empty-note">No orders yet. Place a test order, or run the load script in harness/.</p>
      ) : (
        <ol>
          {orders.map((o) => (
            <li key={o.id}>
              <button onClick={() => onPick(o.id)}>
                <span className={`state s-${o.state}`}>{STATE_LABEL[o.state] ?? o.state}</span>
                <span className="amt">{money(o.amount_minor)}</span>
                <span className="ship">{o.shipments} {o.shipments === 1 ? 'shipment' : 'shipments'}</span>
                <span className="when">{ago(o.created_at, now)}</span>
              </button>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function Inspector({ view, explain, now, onClose }: { view: OrderView; explain: Explain | null; now: number; onClose: () => void }) {
  const g = explain?.greedy;
  return (
    <section className="inspector" aria-label="Order detail">
      <div className="insp-head">
        <div>
          <h2>Order <code>{view.order_id.slice(0, 8)}</code></h2>
          <p><span className={`state s-${view.status}`}>{STATE_LABEL[view.status] ?? view.status}</span> {money(view.amount_minor)}</p>
        </div>
        <button className="ghost" onClick={onClose}>Back to all orders</button>
      </div>

      {explain && (
        <div className="why">
          <h3>Why these nodes</h3>
          <ul className="chosen-list">
            {explain.chosen.map((c) => (
              <li key={c.node}>
                <strong>{c.node}</strong> <span className="km">{Math.round(c.km)} km</span>
                <span className="lines">{c.lines.map((l) => `${l.qty}× ${l.sku}`).join(', ')}</span>
              </li>
            ))}
          </ul>
          {g && (
            <p className="compare">
              {explain.beat_greedy
                ? <>Nearest-node-per-line would ship from <strong>{g.nodes.join(' + ')}</strong>: {g.shipments} shipments, {Math.round(g.total_km)} km. This order needs {explain.shipments}.</>
                : <>Nearest-node-per-line picks the same {g.shipments === 1 ? 'node' : 'nodes'}; nothing to improve.</>}
            </p>
          )}
          <p className="search">
            {explain.optimal ? 'Proven optimal' : 'Best found within the search budget'} after {int(explain.search_expansions)} search steps over {explain.candidates_considered} nodes with stock
            {explain.replans > 0 ? `, re-planned ${explain.replans}× after losing a race for a unit` : ''}.
          </p>
        </div>
      )}

      <div className="timeline">
        <h3>Checkout steps</h3>
        <ol>
          {view.history.map((h, i) => (
            <li key={i} className={`t-${h.state}`}>
              <span className="t-state">{STATE_LABEL[h.state] ?? h.state}</span>
              <span className="t-meta">{h.by}{h.note ? `, ${h.note.replace(':', ' ')}` : ''}, {ago(h.at, now)}</span>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

function useNow() {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  return now;
}

/** Briefly ring the nodes that just shipped a newly confirmed order. */
function usePulses(orders: OrderRow[]) {
  const seen = useRef<Set<string> | null>(null);
  const [pulses, setPulses] = useState<{ node: string; key: string }[]>([]);
  useEffect(() => {
    const confirmed = orders.filter((o) => o.state === 'CONFIRMED');
    if (!seen.current) { seen.current = new Set(confirmed.map((o) => o.id)); return; }
    const fresh = confirmed.filter((o) => !seen.current!.has(o.id)).slice(0, 6);
    fresh.forEach((o) => seen.current!.add(o.id));
    if (!fresh.length) return;
    Promise.all(fresh.map((o) => getJson<OrderView>(`/api/orders/${o.id}`).catch(() => null))).then((views) => {
      const add = views.flatMap((v) => v ? [...new Set(v.allocations.map((a) => a.node_id))].map((n) => ({ node: n, key: `${v.order_id}-${n}` })) : []);
      setPulses((p) => [...p, ...add]);
      window.setTimeout(() => setPulses((p) => p.filter((x) => !add.includes(x))), 1600);
    });
  }, [orders]);
  return pulses;
}
