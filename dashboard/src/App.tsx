import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { MotionConfig, motion, AnimatePresence } from 'motion/react';
import {
  Boxes, Check, CircleAlert, LayoutGrid, Map as MapIcon, Moon, Search, ShieldCheck, ShoppingCart, Sun, Zap, type LucideIcon,
} from 'lucide-react';
import { Atlas } from './Atlas';
import { Count, Delta, Donut, EASE, Equaliser, Gauge, Land, MiniBars, MiniRing, Segmented, Sheet, Spark } from './ui';
import {
  usePoll, money, int, ago, placeOrder, STATE_LABEL,
  type Node, type NodeStock, type SkuSummary, type OrderRow, type Stats, type Invariants, type Explain, type OrderView, type Savings,
} from './api';

type View = 'overview' | 'orders' | 'inventory' | 'network';
const VIEWS: { id: View; label: string; icon: LucideIcon; title: string }[] = [
  { id: 'overview', label: 'Overview', icon: LayoutGrid, title: 'Flash sale, live' },
  { id: 'orders', label: 'Orders', icon: ShoppingCart, title: 'Orders' },
  { id: 'inventory', label: 'Inventory', icon: Boxes, title: 'Stock by SKU' },
  { id: 'network', label: 'Network', icon: MapIcon, title: 'Fulfilment network' },
];
const OPEN = ['RESERVATION_CONFIRMED', 'PAYMENT_PENDING', 'PAID'];

export function App() {
  const [view, setView] = useState<View>('overview');
  const [theme, setTheme] = useState<'light' | 'dark'>(() =>
    (localStorage.getItem('theme') as 'light' | 'dark') ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  useEffect(() => { localStorage.setItem('theme', theme); }, [theme]);

  const nodes = usePoll<Node[]>('/api/nodes', 60000).data ?? [];
  const nodeStock = usePoll<NodeStock[]>('/api/inventory/nodes', 1500).data ?? [];
  const skus = usePoll<SkuSummary[]>('/api/inventory/summary', 1500).data ?? [];
  const stats = usePoll<Stats>('/api/stats', 1000).data;
  const recent = usePoll<OrderRow[]>('/api/orders?limit=60', 1000).data ?? [];
  const inv = usePoll<Invariants>('/api/invariants', 3000).data;
  const r1 = usePoll<{ ok: boolean }>('/replica/api1', 2000);
  const r2 = usePoll<{ ok: boolean }>('/replica/api2', 2000);

  const [openOrder, setOpenOrder] = useState<string | null>(null);
  const [toasts, setToasts] = useState<{ id: number; text: string; ok: boolean }[]>([]);
  const toast = useCallback((text: string, ok = true) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-2), { id, text, ok }]);
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3200);
  }, []);
  const [busy, setBusy] = useState(false);
  const send = async (n: number) => {
    setBusy(true);
    try {
      const res = await Promise.all(Array.from({ length: n }, () => placeOrder(skus)));
      if (n === 1) {
        const r = res[0];
        const msg = r.status === 201 ? `Order confirmed, ${r.body.shipments} shipment${r.body.shipments > 1 ? 's' : ''}`
          : r.status === 409 ? 'Out of stock. Nothing was held or charged.'
          : r.status === 402 ? 'Payment declined. Stock returned.'
          : r.status === 202 ? 'Payment result unknown. Reconciling with the provider.' : `Request failed (${r.status})`;
        toast(msg, r.status === 201);
        if (r.body.order_id) setOpenOrder(r.body.order_id);
      } else {
        toast(`${res.filter((r) => r.status === 201).length} of ${n} orders confirmed`);
      }
    } finally { setBusy(false); }
  };

  const title = VIEWS.find((v) => v.id === view)!.title;
  const replicasUp = [r1, r2].filter((r) => r.data && !r.error).length;
  const held = stats?.holds.find((h) => h.status === 'HELD')?.n ?? 0;

  return (
    <MotionConfig reducedMotion="user">
      <div className="app" data-theme={theme}>
        <div className="mesh" aria-hidden="true"><i /><i /><i /><i /><i /></div>

        <nav className="dock" aria-label="Sections">
          <div className="dock-brand">
            <span className="logo" aria-hidden="true"><Zap size={18} strokeWidth={2.4} /></span>
            <span><b>Inventory engine</b><small>Flash-sale allocation</small></span>
          </div>
          <div className="dock-items">
            {VIEWS.map((v) => (
              <button key={v.id} className="dock-btn" aria-current={view === v.id ? 'page' : undefined} onClick={() => setView(v.id)}>
                <v.icon size={18} aria-hidden="true" /><span className="dock-label">{v.label}</span>
              </button>
            ))}
          </div>
          <span className="dock-sep" aria-hidden="true" />
          <div className="dock-net" aria-hidden="true">
            <small>Network</small>
            <span>5 warehouses</span><span>200 stores</span><span>50 SKUs</span>
          </div>
          <button className="dock-btn dock-theme" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>
            {theme === 'dark' ? <Sun size={18} aria-hidden="true" /> : <Moon size={18} aria-hidden="true" />}
            <span className="dock-label">{theme === 'dark' ? 'Light theme' : 'Dark theme'}</span>
          </button>
        </nav>

        <div className="frame">
          <header className="topbar">
            <div className="brand">
              <span className="logo" aria-hidden="true"><Zap size={18} strokeWidth={2.4} /></span>
              <span><b>Inventory engine</b><small>5 warehouses, 200 stores, 50 SKUs</small></span>
            </div>
            <div className="status">
              <span className={`chip ${replicasUp === 2 ? '' : 'bad'}`} title="Health of the two API replicas">
                <Replica up={!!r1.data && !r1.error} name="api1" /><Replica up={!!r2.data && !r2.error} name="api2" />
              </span>
              <span className={`chip ${inv ? (inv.ok ? 'good' : 'bad') : ''}`} role="status">
                {inv?.ok ? <ShieldCheck size={15} /> : <CircleAlert size={15} />}
                {inv ? (inv.ok ? 'No oversell' : 'Invariant broken') : 'Checking'}
              </span>
            </div>
          </header>

          <main className="main">
            <div className="page-head">
              <motion.h1 key={view} initial={{ opacity: 0, y: 14 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.6, ease: EASE }}>{title}</motion.h1>
              <div className="head-actions">
                <span className="live"><span className="ping" aria-hidden="true" /><b><Count value={held} format={int} /></b> carts holding stock</span>
                <button className="btn" onClick={() => send(25)} disabled={busy || !skus.length}>Send 25 orders</button>
                <button className="btn ink" onClick={() => send(1)} disabled={busy || !skus.length}>Place a test order</button>
              </div>
            </div>

            <AnimatePresence mode="wait" initial={false}>
              <motion.div key={view} exit={{ opacity: 0, y: -8, transition: { duration: 0.18 } }}>
                {view === 'overview' && <Overview stats={stats} skus={skus} recent={recent} inv={inv} nodes={nodes} nodeStock={nodeStock} onOpen={setOpenOrder} onGo={setView} />}
                {view === 'orders' && <Orders stats={stats} onOpen={setOpenOrder} />}
                {view === 'inventory' && <Inventory skus={skus} />}
                {view === 'network' && <Network nodes={nodes} nodeStock={nodeStock} recent={recent} onOpen={setOpenOrder} />}
              </motion.div>
            </AnimatePresence>
          </main>
        </div>

        <OrderSheet id={openOrder} nodes={nodes} nodeStock={nodeStock} onClose={() => setOpenOrder(null)} />

        <div className="toasts" role="status" aria-live="polite">
          <AnimatePresence>
            {toasts.map((t) => (
              <motion.div key={t.id} layout className="toast" initial={{ opacity: 0, y: 14, scale: 0.96 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 8 }} transition={{ duration: 0.4, ease: EASE }}>
                <span className={`toast-icon ${t.ok ? '' : 'warn'}`}>{t.ok ? <Check size={14} strokeWidth={2.6} /> : <CircleAlert size={14} />}</span>{t.text}
              </motion.div>
            ))}
          </AnimatePresence>
        </div>
      </div>
    </MotionConfig>
  );
}

function Replica({ up, name }: { up: boolean; name: string }) {
  return <span className={`rep ${up ? 'up' : 'down'}`}><i />{name}<span className="sr-only">{up ? ' serving' : ' down'}</span></span>;
}

/* =====================================================================
   Overview
   ===================================================================== */
function Overview({ stats, skus, recent, inv, nodes, nodeStock, onOpen, onGo }: {
  stats: Stats | undefined | null; skus: SkuSummary[]; recent: OrderRow[]; inv: Invariants | null | undefined;
  nodes: Node[]; nodeStock: NodeStock[]; onOpen: (id: string) => void; onGo: (v: View) => void;
}) {
  const count = (st: string) => stats?.orders.find((o) => o.state === st)?.n ?? 0;
  const confirmed = count('CONFIRMED');
  const revenue = stats?.orders.find((o) => o.state === 'CONFIRMED')?.amount ?? 0;
  const initial = stats?.stock.initial ?? 0, sold = stats?.stock.sold ?? 0, reserved = stats?.stock.reserved ?? 0;
  const safety = skus.reduce((a, k) => a + k.safety, 0);
  const sellable = skus.reduce((a, k) => a + k.sellable, 0);
  const onlineUnits = Math.max(1, initial - safety);
  const avgShip = stats?.shipments.avg ?? 0;
  const splitPct = stats?.shipments.n ? stats.shipments.split / stats.shipments.n : 0;

  // orders per second over the last 8 seconds
  const perSec = useMemo(() => {
    const by = new Map((stats as any)?.per_second?.map((p: { t: string; n: number }) => [Math.floor(new Date(p.t).getTime() / 1000), p.n]) ?? []);
    const now = Math.floor(Date.now() / 1000) - 1;
    return Array.from({ length: 8 }, (_, i) => Number(by.get(now - 7 + i) ?? 0));
  }, [stats]);
  // revenue history sampled client-side
  const revHist = useHistory(revenue, 12);
  const confirmedRecent = recent.filter((o) => o.state === 'CONFIRMED').slice(0, 10).reverse().map((o) => Number(o.shipments));

  const savings = usePoll<Savings>('/api/stats/savings', 2000).data;
  const latest = recent.find((o) => o.state === 'CONFIRMED' && Number(o.shipments) >= 1);
  const [pick, setPick] = useState<string | null>(null);
  const focusId = pick ?? latest?.id ?? null;
  const explain = usePoll<Explain>(focusId ? `/api/orders/${focusId}/allocation` : null, 4000).data;

  const outcomes = [
    { label: 'Confirmed', value: confirmed, color: 'var(--c-up)' },
    { label: 'Declined', value: count('PAYMENT_DECLINED'), color: 'var(--c-coral)' },
    { label: 'Not charged after timeout', value: count('PAYMENT_FAILED'), color: 'var(--c-lemon-ink)' },
    { label: 'Payment unknown', value: count('PAYMENT_UNKNOWN'), color: 'var(--c-warn)' },
    { label: 'Checking out', value: OPEN.reduce((a, s) => a + count(s), 0), color: 'var(--c-sky-ink)' },
  ];
  const totalOrders = outcomes.reduce((a, o) => a + o.value, 0);
  const [focus, setFocus] = useState(-1);
  const big = outcomes.reduce((b, p, j) => (p.value > outcomes[b].value ? j : b), 0);
  const shown = outcomes[focus < 0 ? big : focus];

  return (
    <div className="grid12">
      <section className="kpis" aria-label="Key figures">
        <Tile i={0} tone="hero" label="Confirmed orders" value={confirmed} format={int}
          foot={<>{perSec.reduce((a, b) => a + b, 0)} in the last 8 s</>} more="See orders" onMore={() => onGo('orders')}>
          <MiniBars values={perSec} />
        </Tile>
        <Tile i={1} tone="plain" label="Revenue confirmed" value={revenue / 100} format={(n) => `$${Math.round(n).toLocaleString('en-US')}`}
          foot={<Delta text={`${int(count('PAYMENT_DECLINED') + count('PAYMENT_FAILED'))} not charged`} down />} more="See orders" onMore={() => onGo('orders')}>
          <Spark values={revHist} />
        </Tile>
        <Tile i={2} tone="plain" label="Units sold online" value={sold} format={int}
          foot={<>{int(sellable)} still sellable</>} more="See inventory" onMore={() => onGo('inventory')}>
          <MiniRing share={sold / onlineUnits} />
        </Tile>
        <Tile i={3} tone="plain" label="Shipments per order" value={avgShip} format={(n) => n.toFixed(2)}
          foot={<>{Math.round(splitPct * 100)}% of orders split</>} more="Why these nodes" onMore={() => onGo('network')}>
          <Equaliser values={confirmedRecent.length ? confirmedRecent : [1]} />
        </Tile>
      </section>

      <SavingsBand s={savings} onGo={onGo} />

      <Land i={1} className="ocean span4 integrity" label="Stock integrity">
        <header className="card-head"><h2>Stock integrity</h2></header>
        <Gauge value={(sold / onlineUnits) * 100} label="of online stock sold" />
        <ul className="checks">
          {(inv?.checks ?? []).map((c) => (
            <li key={c.name} className={c.ok ? 'ok' : 'fail'}>
              <span className="check-mark">{c.ok ? <Check size={12} strokeWidth={3} /> : <CircleAlert size={12} />}</span>{c.name}
            </li>
          ))}
        </ul>
        <p className="fine">Recomputed every 3 s from the hold and allocation ledgers, not from the counters.</p>
      </Land>

      <Land i={2} className="pane span8 map-card" label="Why this node">
        <header className="card-head">
          <h2>{explain ? <>Order <code>{explain.order_id.slice(0, 8)}</code> ships from {explain.chosen.map((c) => c.node).join(' + ')}</> : 'Latest allocation'}</h2>
          {explain && <button className="link" onClick={() => onOpen(explain.order_id)}>Open order</button>}
        </header>
        <div className="map-split">
          <Atlas nodes={nodes} stock={nodeStock} explain={explain ?? null} pulses={[]} compact />
          {explain && <WhyPanel explain={explain} />}
        </div>
        <div className="recent-strip" aria-label="Pick a recent order">
          {recent.filter((o) => o.state === 'CONFIRMED').slice(0, 8).map((o) => (
            <button key={o.id} className={focusId === o.id ? 'on' : ''} onClick={() => setPick(o.id)}>
              {o.id.slice(0, 6)}<em>{o.shipments}×</em>
            </button>
          ))}
        </div>
      </Land>

      <Land i={3} className="pane span7" label="Every unit accounted for">
        <header className="card-head"><h2>Every unit, accounted for</h2></header>
        <div className="eq">
          <Term n={sold} label="sold" cls="sold" /><span className="op">+</span>
          <Term n={reserved} label="held" cls="held" /><span className="op">+</span>
          <Term n={initial - sold - reserved} label="available" cls="avail" /><span className="op">=</span>
          <Term n={initial} label="initial" cls="init" />
        </div>
        <StackBar parts={[{ v: sold, cls: 'sold', label: 'Sold' }, { v: reserved, cls: 'held', label: 'Held in carts and checkouts' },
          { v: sellable, cls: 'avail', label: 'Sellable online' }, { v: safety, cls: 'safety', label: 'Safety stock' }]} />
        <ul className="legend-row">
          <li><i className="sold" />Sold</li><li><i className="held" />Held in carts</li><li><i className="avail" />Sellable online</li><li><i className="safety" />Safety stock, stores only</li>
        </ul>
        <p className="fine">Unpaid holds return on their own after {Math.round((stats?.hold_ttl_seconds ?? 300) / 60)} minutes. Online orders can never take the {int(safety)} units of safety stock.</p>
      </Land>

      <Land i={4} className="pane span5" label="Order outcomes">
        <header className="card-head"><h2>Order outcomes</h2></header>
        <div className="donut-row">
          <div>
            <p className="big"><Count value={totalOrders} format={int} /></p>
            <p className="muted small">checkouts so far</p>
            <ul className="donut-legend">
              {outcomes.map((p, i) => (
                <li key={p.label}>
                  <button className={focus >= 0 && focus !== i ? 'dim' : ''} onPointerEnter={() => setFocus(i)} onPointerLeave={() => setFocus(-1)} onFocus={() => setFocus(i)} onBlur={() => setFocus(-1)}>
                    <i style={{ background: p.color }} /><span>{p.label}</span><b>{int(p.value)}</b>
                  </button>
                </li>
              ))}
            </ul>
          </div>
          <div className="donut-box">
            <Donut parts={outcomes} total={totalOrders} focus={focus} setFocus={setFocus} />
            <div className="donut-center"><b>{totalOrders ? Math.round((shown.value / totalOrders) * 100) : 0}%</b><small>{shown.label}</small></div>
          </div>
        </div>
      </Land>
    </div>
  );
}

/** What the allocator saved against "nearest node for each line", in parcels, money and km. */
function SavingsBand({ s, onGo }: { s: Savings | null | undefined; onGo: (v: View) => void }) {
  const pct = s && s.greedy_parcels ? s.parcels_saved / s.greedy_parcels : 0;
  const share = s && s.greedy_parcels ? s.parcels / s.greedy_parcels : 1;
  const per = s ? money(s.parcel_cost_minor) : '$8.00';
  const km = s?.km_saved ?? 0;
  return (
    <Land i={0} className="pane span12 savings" label="Shipping saved">
      <div className="sv-lead">
        <h2>Shipping saved this sale</h2>
        <p className="muted small">
          Compared with shipping each item from its nearest node, over {int(s?.compared ?? 0)} confirmed orders.
          {s?.greedy_could_not_fill ? ` ${int(s.greedy_could_not_fill)} more orders could not have shipped at all that way.` : ''}
          {km < 0 ? ` Fewer parcels can mean a longer trip: ${int(-km)} km more in total, a trade the engine makes on purpose.` : km > 0 ? ` It also drove ${int(km)} km less.` : ''}
        </p>
        <button className="link" onClick={() => onGo('network')}>See where orders ship from</button>
      </div>
      <div className="sv-figs">
        <div className="sv-fig">
          <b><Count value={s?.parcels_saved ?? 0} format={int} /></b>
          <span>fewer parcels</span>
          <small>{int(s?.parcels ?? 0)} sent instead of {int(s?.greedy_parcels ?? 0)}, {Math.round(pct * 100)}% fewer</small>
        </div>
        <div className="sv-fig accent">
          <b><Count value={(s?.cost_saved_minor ?? 0) / 100} format={(n) => `$${Math.round(n).toLocaleString('en-US')}`} /></b>
          <span>saved on shipping</span>
          <small>Estimate at {per} per parcel</small>
        </div>
        <div className="sv-fig">
          <b><Count value={s?.beat_greedy ?? 0} format={int} /></b>
          <span>orders shipped smarter</span>
          <small>of {int(s?.compared ?? 0)}; the rest matched nearest-node already</small>
        </div>
      </div>
      <div className="sv-bars" role="img" aria-label={`Parcels: ${s?.parcels ?? 0} with this engine, ${s?.greedy_parcels ?? 0} with nearest node per item`}>
        <div className="sv-bar"><span>Nearest node per item</span><i><em className="greedy" /></i><b>{int(s?.greedy_parcels ?? 0)}</b></div>
        <div className="sv-bar"><span>This engine</span><i><motion.em className="ours" initial={{ scaleX: 0 }} animate={{ scaleX: share }} transition={{ duration: 1.2, ease: EASE }} /></i><b>{int(s?.parcels ?? 0)}</b></div>
      </div>
    </Land>
  );
}

function Tile({ i, tone, label, value, format, foot, more, onMore, children }: {
  i: number; tone: string; label: string; value: number; format: (n: number) => string; foot: ReactNode; more: string; onMore: () => void; children: ReactNode;
}) {
  return (
    <motion.article className={`tile ${tone}`} initial={{ opacity: 0, y: 14 }} animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.6, ease: EASE, delay: 0.1 + i * 0.07 }}>
      <h2>{label}</h2>
      <div className="tile-row">
        <div>
          <p className="tile-value"><Count value={value} format={format} /></p>
          <p className="tile-foot">{foot}</p>
        </div>
        <div className="tile-viz">{children}</div>
      </div>
      <button className="tile-more" onClick={onMore}>{more}</button>
    </motion.article>
  );
}

function WhyPanel({ explain }: { explain: Explain }) {
  const g = explain.greedy;
  return (
    <div className="why">
      <ul className="chosen">
        {explain.chosen.map((c) => (
          <li key={c.node}><b>{c.node}</b><span className="km">{Math.round(c.km)} km</span>
            <span className="lines">{c.lines.map((l) => `${l.qty}× ${l.sku}`).join(', ')}</span></li>
        ))}
      </ul>
      {g && (explain.beat_greedy
        ? <p className="vs">Nearest node per line would ship from <b>{g.nodes.join(' + ')}</b>: {g.shipments} shipments, {Math.round(g.total_km)} km. This order needs {explain.shipments}.</p>
        : <p className="vs same">Nearest node per line picks the same {g.shipments === 1 ? 'node' : 'nodes'}.</p>)}
      <p className="fine">{explain.optimal ? 'Proven optimal' : 'Best within the search budget'} after {int(explain.search_expansions)} search steps over {explain.candidates_considered} nodes with stock{explain.replans ? `, re-planned ${explain.replans}× after losing a race` : ''}.</p>
    </div>
  );
}

function Term({ n, label, cls }: { n: number; label: string; cls: string }) {
  return <div className={`term ${cls}`}><span className="num"><Count value={n} format={int} /></span><span className="lbl">{label}</span></div>;
}

function StackBar({ parts, thin }: { parts: { v: number; cls: string; label?: string }[]; thin?: boolean }) {
  return (
    <div className={`stack${thin ? ' thin' : ''}`} role="img" aria-label={parts.map((p) => `${p.label ?? p.cls} ${p.v}`).join(', ')}>
      {parts.map((p) => p.v > 0 && <span key={p.cls} className={`sb ${p.cls}`} style={{ flexGrow: p.v }} title={p.label ? `${p.label}: ${p.v}` : undefined} />)}
    </div>
  );
}

function useHistory(value: number, n: number) {
  const [hist, setHist] = useState<number[]>([]);
  useEffect(() => { setHist((h) => (h[h.length - 1] === value && h.length > 1 ? h : [...h, value].slice(-n))); }, [value, n]);
  return hist.length ? hist : [0];
}

/* =====================================================================
   Orders
   ===================================================================== */
type OrderTab = 'all' | 'CONFIRMED' | 'PAYMENT_UNKNOWN' | 'PAYMENT_DECLINED' | 'PAYMENT_FAILED';
const ORDER_TABS: { id: OrderTab; label: string }[] = [
  { id: 'all', label: 'All' }, { id: 'CONFIRMED', label: 'Confirmed' }, { id: 'PAYMENT_UNKNOWN', label: 'Payment unknown' },
  { id: 'PAYMENT_DECLINED', label: 'Declined' }, { id: 'PAYMENT_FAILED', label: 'Not charged' },
];

function Orders({ stats, onOpen }: { stats: Stats | null | undefined; onOpen: (id: string) => void }) {
  const [tab, setTab] = useState<OrderTab>('all');
  const [q, setQ] = useState('');
  const rows = usePoll<OrderRow[]>(`/api/orders?limit=200${tab === 'all' ? '' : `&state=${tab}`}`, 1500).data ?? [];
  const now = useNow();
  const counts = useMemo(() => {
    const c: Partial<Record<OrderTab, number>> = { all: stats?.orders.reduce((a, o) => a + o.n, 0) ?? 0 };
    for (const t of ORDER_TABS) if (t.id !== 'all') c[t.id] = stats?.orders.find((o) => o.state === t.id)?.n ?? 0;
    return c;
  }, [stats]);
  const shown = rows.filter((o) => !q.trim() || o.id.startsWith(q.trim().toLowerCase()));
  return (
    <div className="stack-v">
      <div className="toolbar">
        <div className="scroll-x"><Segmented label="Order status" items={ORDER_TABS} value={tab} onChange={setTab} counts={counts} /></div>
        <label className="search">
          <span className="sr-only">Find an order by id</span>
          <Search size={16} aria-hidden="true" />
          <input placeholder="Order id" value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
      </div>
      <Land i={1} className="pane table-pane" label="Orders">
        <div className="scroll-x">
          <table>
            <thead><tr><th>Order</th><th>Placed</th><th className="num">Shipments</th><th className="num">Amount</th><th>Status</th></tr></thead>
            <tbody>
              {shown.map((o) => (
                <tr key={o.id} tabIndex={0} onClick={() => onOpen(o.id)} onKeyDown={(e) => { if (e.key === 'Enter') onOpen(o.id); }}>
                  <td className="mono">{o.id.slice(0, 8)}</td>
                  <td className="muted">{ago(o.created_at, now)}</td>
                  <td className="num">{o.state === 'CONFIRMED' ? o.shipments : '–'}</td>
                  <td className="num strong">{money(o.amount_minor)}</td>
                  <td><Status s={o.state} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          {!shown.length && <div className="empty"><b>No orders here</b><span>Place a test order, or run the load script in harness/.</span></div>}
        </div>
      </Land>
    </div>
  );
}

function Status({ s }: { s: string }) {
  return <span className={`status-dot s-${s}`}><i />{STATE_LABEL[s] ?? s}</span>;
}

/* =====================================================================
   Order sheet: the saga, step by step, and why these nodes
   ===================================================================== */
const FLOW = ['RESERVATION_CONFIRMED', 'PAYMENT_PENDING', 'PAID', 'CONFIRMED'];
const FLOW_LABEL = ['Stock held', 'Charging', 'Paid', 'Confirmed'];

function OrderSheet({ id, nodes, nodeStock, onClose }: { id: string | null; nodes: Node[]; nodeStock: NodeStock[]; onClose: () => void }) {
  const view = usePoll<OrderView>(id ? `/api/orders/${id}` : null, 1500).data;
  const explain = usePoll<Explain>(id ? `/api/orders/${id}/allocation` : null, 4000).data;
  const now = useNow();
  const v = view && view.order_id === id ? view : null;
  const failed = v && ['PAYMENT_DECLINED', 'PAYMENT_FAILED'].includes(v.status);
  const reached = v ? Math.max(...v.history.map((h) => FLOW.indexOf(h.state))) : 0;
  return (
    <Sheet open={!!id} onClose={onClose} title={<>Order <code>{id?.slice(0, 8)}</code></>}>
      {v && (
        <>
          <div className="sheet-meta"><Status s={v.status} /><span>{money(v.amount_minor)}</span>{v.status === 'CONFIRMED' && <span>{v.shipments} shipment{v.shipments > 1 ? 's' : ''}</span>}</div>
          <ol className="stepper" aria-label="Checkout progress">
            <span className="stepper-line" aria-hidden="true"><motion.span initial={{ scaleX: 0 }} animate={{ scaleX: Math.max(0, reached) / 3 }} transition={{ duration: 0.8, ease: EASE }} /></span>
            {FLOW_LABEL.map((l, i) => {
              const done = i <= reached && !(failed && i > reached);
              const isFail = failed && i === reached + 1;
              return (
                <li key={l} className={`${done ? 'done' : ''} ${isFail ? 'fail' : ''}`}>
                  <span className="step-dot">{done ? <Check size={13} strokeWidth={3} /> : isFail ? '✕' : i + 1}</span>
                  <span className="step-label">{isFail ? (v.status === 'PAYMENT_DECLINED' ? 'Declined' : 'Not charged') : l}</span>
                </li>
              );
            })}
          </ol>
          {explain && explain.order_id === id && (
            <section className="sheet-sec">
              <h3>Why these nodes</h3>
              <div className="sheet-map"><Atlas nodes={nodes} stock={nodeStock} explain={explain} pulses={[]} compact /></div>
              <WhyPanel explain={explain} />
            </section>
          )}
          <section className="sheet-sec">
            <h3>Activity</h3>
            <ol className="timeline">
              {[...v.history].reverse().map((h, i) => (
                <li key={i} className={`t-${h.state}`}>
                  <b>{STATE_LABEL[h.state] ?? h.state}</b>
                  <small>{h.note ? `${h.note.replace(':', ' ')}, ` : ''}by {h.by}, {ago(h.at, now)}</small>
                </li>
              ))}
            </ol>
          </section>
        </>
      )}
    </Sheet>
  );
}

/* =====================================================================
   Inventory
   ===================================================================== */
function Inventory({ skus }: { skus: SkuSummary[] }) {
  const [q, setQ] = useState('');
  const [only, setOnly] = useState<'all' | 'low' | 'out'>('all');
  const rows = skus
    .filter((k) => !q.trim() || `${k.sku} ${k.name}`.toLowerCase().includes(q.trim().toLowerCase()))
    .filter((k) => only === 'all' || (only === 'out' ? k.sellable === 0 : k.sellable > 0 && k.sellable <= 5));
  const counts = { all: skus.length, low: skus.filter((k) => k.sellable > 0 && k.sellable <= 5).length, out: skus.filter((k) => k.sellable === 0).length };
  return (
    <div className="stack-v">
      <div className="toolbar">
        <Segmented label="Stock filter" items={[{ id: 'all', label: 'All SKUs' }, { id: 'low', label: 'Low' }, { id: 'out', label: 'Sold out online' }]} value={only} onChange={setOnly} counts={counts} />
        <label className="search"><span className="sr-only">Find a SKU</span><Search size={16} aria-hidden="true" /><input placeholder="SKU or name" value={q} onChange={(e) => setQ(e.target.value)} /></label>
      </div>
      <Land i={1} className="pane" label="Stock by SKU">
        <ul className="legend-row top">
          <li><i className="sold" />Sold</li><li><i className="held" />Held</li><li><i className="avail" />Sellable online</li><li><i className="safety" />Safety stock</li>
        </ul>
        <ol className="sku-grid">
          {rows.map((k) => (
            <li key={k.sku} className={k.sellable === 0 ? 'out' : ''}>
              <div className="sku-top"><b>{k.name}</b><span>{k.sellable === 0 ? 'Sold out online' : `${k.sellable} left`}</span></div>
              <StackBar thin parts={[{ v: k.sold, cls: 'sold' }, { v: k.reserved, cls: 'held' }, { v: k.sellable, cls: 'avail' }, { v: k.safety, cls: 'safety' }]} />
              <small>{k.sku}, {k.nodes} nodes, {money(k.price_minor)}</small>
            </li>
          ))}
        </ol>
        {!rows.length && <div className="empty"><b>No SKUs match</b><span>Clear the search or pick another filter.</span></div>}
      </Land>
    </div>
  );
}

/* =====================================================================
   Network
   ===================================================================== */
function Network({ nodes, nodeStock, recent, onOpen }: { nodes: Node[]; nodeStock: NodeStock[]; recent: OrderRow[]; onOpen: (id: string) => void }) {
  const pulses = usePulses(recent);
  const wh = nodes.filter((n) => n.kind === 'warehouse');
  const by = new Map(nodeStock.map((s) => [s.node_id, s]));
  return (
    <div className="grid12">
      <Land i={0} className="pane span8" label="Network map">
        <header className="card-head"><h2>Every node, live</h2><span className="muted small">Rings flash where new orders ship from</span></header>
        <Atlas nodes={nodes} stock={nodeStock} explain={null} pulses={pulses} />
      </Land>
      <Land i={1} className="pane span4" label="Warehouses">
        <header className="card-head"><h2>Warehouses</h2></header>
        <ul className="wh-list">
          {wh.map((n) => {
            const s = by.get(n.id);
            const total = Math.max(1, (s?.initial ?? 0));
            return (
              <li key={n.id}>
                <div className="wh-top"><b>{n.id}</b><span>{n.name}</span><em>{s?.sellable ?? 0} sellable</em></div>
                <StackBar thin parts={[{ v: s?.sold ?? 0, cls: 'sold' }, { v: s?.reserved ?? 0, cls: 'held' }, { v: s?.sellable ?? 0, cls: 'avail' }, { v: Math.max(0, total - (s?.sold ?? 0) - (s?.reserved ?? 0) - (s?.sellable ?? 0)), cls: 'safety' }]} />
              </li>
            );
          })}
        </ul>
        <h3 className="sub">Latest confirmed</h3>
        <ul className="mini-orders">
          {recent.filter((o) => o.state === 'CONFIRMED').slice(0, 6).map((o) => (
            <li key={o.id}><button onClick={() => onOpen(o.id)}><span className="mono">{o.id.slice(0, 8)}</span><span>{o.shipments} shipment{Number(o.shipments) > 1 ? 's' : ''}</span><b>{money(o.amount_minor)}</b></button></li>
          ))}
        </ul>
      </Land>
    </div>
  );
}

/* ---------- hooks ---------- */
function useNow() {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  return now;
}

/** Briefly ring the nodes that shipped newly confirmed orders. */
function usePulses(orders: OrderRow[]) {
  const seen = useRef<Set<string> | null>(null);
  const [pulses, setPulses] = useState<{ node: string; key: string }[]>([]);
  useEffect(() => {
    const confirmed = orders.filter((o) => o.state === 'CONFIRMED');
    if (!seen.current) { seen.current = new Set(confirmed.map((o) => o.id)); return; }
    const fresh = confirmed.filter((o) => !seen.current!.has(o.id)).slice(0, 6);
    fresh.forEach((o) => seen.current!.add(o.id));
    if (!fresh.length) return;
    Promise.all(fresh.map((o) => fetch(`/api/orders/${o.id}`).then((r) => r.json()).catch(() => null))).then((views: (OrderView | null)[]) => {
      const add = views.flatMap((v) => (v ? [...new Set(v.allocations.map((a) => a.node_id))].map((n) => ({ node: n, key: `${v.order_id}-${n}` })) : []));
      setPulses((p) => [...p, ...add]);
      window.setTimeout(() => setPulses((p) => p.filter((x) => !add.includes(x))), 1600);
    });
  }, [orders]);
  return pulses;
}
