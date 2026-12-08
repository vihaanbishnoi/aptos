import { useMemo, useState } from 'react';
import type { Explain, Node, NodeStock } from './api';

interface Props {
  nodes: Node[];
  stock: NodeStock[];
  explain: Explain | null;
  pulses: { node: string; key: string }[];
  /** Smaller variant for cards: no axis labels, shorter legend. */
  compact?: boolean;
}

const PAD = 40;
const SIZE = 1000 + PAD * 2;

/** The fulfilment network on its 1000 x 1000 km grid. */
export function Atlas({ nodes, stock, explain, pulses, compact = false }: Props) {
  const [hover, setHover] = useState<string | null>(null);
  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const stockBy = useMemo(() => new Map(stock.map((s) => [s.node_id, s])), [stock]);
  const at = (n: { x_km: number; y_km: number }) => ({ x: n.x_km + PAD, y: n.y_km + PAD });

  const chosen = new Set(explain?.chosen.map((c) => c.node) ?? []);
  const greedyOnly = (explain?.greedy?.nodes ?? []).filter((n) => !chosen.has(n));
  const dest = explain ? { x: explain.destination.x + PAD, y: explain.destination.y + PAD } : null;
  const hovered = hover ? byId.get(hover) : null;
  const hs = hover ? stockBy.get(hover) : null;

  return (
    <div className={`atlas${compact ? ' compact' : ''}`}>
      <svg viewBox={`0 0 ${SIZE} ${SIZE}`} role="img" aria-label="Map of warehouses and stores with live stock">
        <defs>
          <pattern id="grid" width="100" height="100" patternUnits="userSpaceOnUse" x={PAD} y={PAD}>
            <path d="M100 0H0V100" fill="none" className="grid-line" />
          </pattern>
        </defs>
        <rect x={PAD} y={PAD} width="1000" height="1000" fill="url(#grid)" className="grid-frame" />
        {!compact && [0, 250, 500, 750, 1000].map((k) => (
          <g key={k} className="tick">
            <text x={k + PAD} y={PAD - 12} textAnchor="middle">{k}</text>
            <text x={PAD - 10} y={k + PAD + 4} textAnchor="end">{k}</text>
          </g>
        ))}
        {!compact && <text x={SIZE - PAD} y={SIZE - 12} textAnchor="end" className="tick-unit">km</text>}

        {/* stores first, warehouses on top */}
        {nodes.filter((n) => n.kind === 'store').map((n) => {
          const s = stockBy.get(n.id); const p = at(n);
          const sellable = s?.sellable ?? 0;
          const r = 3.2 + Math.sqrt(sellable) * 2.2;
          const dim = explain && !chosen.has(n.id) && !greedyOnly.includes(n.id);
          return (
            <g key={n.id} className={`store${sellable === 0 ? ' empty' : ''}${dim ? ' dim' : ''}`}
               onMouseEnter={() => setHover(n.id)} onMouseLeave={() => setHover(null)}>
              <circle cx={p.x} cy={p.y} r={r} />
              {(s?.reserved ?? 0) > 0 && <circle className="held-ring" cx={p.x} cy={p.y} r={r + 3.5} />}
            </g>
          );
        })}

        {dest && explain && (
          <g className="route">
            {greedyOnly.map((id) => { const n = byId.get(id); if (!n) return null; const p = at(n);
              return <line key={`g${id}`} className="greedy-line" x1={dest.x} y1={dest.y} x2={p.x} y2={p.y} />; })}
            {explain.chosen.map((c) => { const n = byId.get(c.node); if (!n) return null; const p = at(n);
              const mx = (dest.x + p.x) / 2, my = (dest.y + p.y) / 2;
              return (
                <g key={`c${c.node}`}>
                  <line className="chosen-line" x1={dest.x} y1={dest.y} x2={p.x} y2={p.y} />
                  <text className="km-label" x={mx} y={my - 8} textAnchor="middle">{Math.round(c.km)} km</text>
                </g>
              );
            })}
          </g>
        )}

        {nodes.filter((n) => n.kind === 'warehouse').map((n) => {
          const p = at(n); const s = stockBy.get(n.id);
          const dim = explain && !chosen.has(n.id) && !greedyOnly.includes(n.id);
          return (
            <g key={n.id} className={`warehouse${dim ? ' dim' : ''}`}
               onMouseEnter={() => setHover(n.id)} onMouseLeave={() => setHover(null)}>
              <rect x={p.x - 11} y={p.y - 11} width="22" height="22" rx="4" />
              {(s?.reserved ?? 0) > 0 && <rect className="held-ring" x={p.x - 16} y={p.y - 16} width="32" height="32" rx="7" />}
              <text x={p.x + 20} y={p.y + 5}>{n.id}</text>
            </g>
          );
        })}

        {explain && [...chosen].map((id) => { const n = byId.get(id); if (!n) return null; const p = at(n);
          return <circle key={`h${id}`} className="chosen-halo" cx={p.x} cy={p.y} r={n.kind === 'warehouse' ? 22 : 14} />; })}
        {explain && greedyOnly.map((id) => { const n = byId.get(id); if (!n) return null; const p = at(n);
          return <circle key={`gh${id}`} className="greedy-halo" cx={p.x} cy={p.y} r={n.kind === 'warehouse' ? 22 : 12} />; })}

        {dest && (
          <g className="destination">
            <circle cx={dest.x} cy={dest.y} r="16" />
            <circle cx={dest.x} cy={dest.y} r="5" />
            <text x={dest.x} y={dest.y + 38} textAnchor="middle">Customer</text>
          </g>
        )}

        {pulses.map((pl) => { const n = byId.get(pl.node); if (!n) return null; const p = at(n);
          return <circle key={pl.key} className="pulse" cx={p.x} cy={p.y} r="8" />; })}
      </svg>

      {hovered && (
        <div className="node-tip" style={{ left: `${((hovered.x_km + PAD) / SIZE) * 100}%`, top: `${((hovered.y_km + PAD) / SIZE) * 100}%` }}>
          <strong>{hovered.id}</strong> {hovered.name}
          {hs && (
            <dl>
              <div><dt>Sellable online</dt><dd>{hs.sellable}</dd></div>
              <div><dt>Held in carts</dt><dd>{hs.reserved}</dd></div>
              <div><dt>Sold</dt><dd>{hs.sold}</dd></div>
              <div><dt>Safety stock</dt><dd>{hs.safety}</dd></div>
            </dl>
          )}
        </div>
      )}

      <ul className="legend" aria-label="Map legend">
        {!compact && <li><span className="lg-wh" />Warehouse</li>}
        {!compact && <li><span className="lg-store" />Store, sized by sellable units</li>}
        {!compact && <li><span className="lg-empty" />Sold out online</li>}
        {!compact && <li><span className="lg-held" />Units held in carts</li>}
        {explain && <li><span className="lg-chosen" />Ships from</li>}
        {explain && <li><span className="lg-dest" />Customer</li>}
        {explain && greedyOnly.length > 0 && <li><span className="lg-greedy" />Greedy would also use</li>}
      </ul>
    </div>
  );
}
