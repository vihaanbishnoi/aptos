import { useEffect, useRef, type ReactNode, type KeyboardEvent } from 'react';
import { animate, motion, useMotionValue, useReducedMotion, useTransform, AnimatePresence } from 'motion/react';
import { ArrowUp, X } from 'lucide-react';

export const EASE: [number, number, number, number] = [0.16, 1, 0.3, 1];

/** A number that tweens from wherever it is to its new value. */
export function Count({ value, format, duration = 0.9 }: { value: number; format: (n: number) => string; duration?: number }) {
  const reduce = useReducedMotion();
  const mv = useMotionValue(0);
  const text = useTransform(mv, (v) => format(v));
  useEffect(() => {
    if (reduce) { mv.set(value); return; }
    const c = animate(mv, value, { duration, ease: [0.33, 1, 0.68, 1] });
    return () => c.stop();
  }, [value, duration, reduce, mv]);
  return <motion.span>{text}</motion.span>;
}

export function Delta({ text, down }: { text: string; down?: boolean }) {
  return (
    <span className={`delta${down ? ' is-down' : ''}`}>
      <ArrowUp size={12} strokeWidth={2.4} aria-hidden="true" />
      {text}
    </span>
  );
}

/** Segmented control whose highlight slides between equal-width options. */
export function Segmented<T extends string>({ items, value, onChange, label, counts }: {
  items: { id: T; label: string }[]; value: T; onChange: (v: T) => void; label: string; counts?: Partial<Record<T, number>>;
}) {
  const i = Math.max(0, items.findIndex((x) => x.id === value));
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const n = (i + (e.key === 'ArrowRight' ? 1 : items.length - 1)) % items.length;
    onChange(items[n].id);
    (e.currentTarget.querySelectorAll('button')[n] as HTMLButtonElement | undefined)?.focus();
  };
  return (
    <div className="seg" role="tablist" aria-label={label} onKeyDown={onKey} style={{ gridTemplateColumns: `repeat(${items.length}, auto)` }}>
      {items.map((it) => {
        const on = it.id === value;
        return (
          <button key={it.id} type="button" role="tab" aria-selected={on} tabIndex={on ? 0 : -1}
            className={on ? 'on' : ''} onClick={() => onChange(it.id)}>
            {on && <motion.span layoutId={`seg-${label}`} className="seg-pill" transition={{ duration: 0.45, ease: EASE }} />}
            <span className="seg-label">{it.label}{counts?.[it.id] !== undefined && <em>{counts[it.id]}</em>}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Side sheet that slides in from the right; Esc or the backdrop closes it. */
export function Sheet({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const back = document.activeElement as HTMLElement | null;
    const t = window.setTimeout(() => closeRef.current?.focus(), 50);
    const onKey = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => { window.clearTimeout(t); window.removeEventListener('keydown', onKey); back?.focus(); };
  }, [open, onClose]);
  return (
    <AnimatePresence>
      {open && (
        <div className="sheet-wrap">
          <motion.div className="sheet-backdrop" onClick={onClose} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} />
          <motion.aside className="sheet float" role="dialog" aria-modal="true"
            initial={{ x: '105%' }} animate={{ x: 0 }} exit={{ x: '105%' }} transition={{ duration: 0.5, ease: EASE }}>
            <header className="sheet-head">
              <h2>{title}</h2>
              <button ref={closeRef} className="icon-btn" onClick={onClose} aria-label="Close"><X size={18} /></button>
            </header>
            <div className="sheet-body">{children}</div>
          </motion.aside>
        </div>
      )}
    </AnimatePresence>
  );
}

/** A card that lands once, in reading order, on first render. */
export function Land({ i = 0, className = '', children, label }: { i?: number; className?: string; children: ReactNode; label?: string }) {
  return (
    <motion.section aria-label={label} className={className}
      initial={{ opacity: 0, y: 22, scale: 0.985 }} animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ duration: 0.8, ease: EASE, delay: 0.05 + i * 0.06 }}>
      {children}
    </motion.section>
  );
}

/* ---------- tiny charts for the KPI tiles ---------- */

export function MiniBars({ values }: { values: number[] }) {
  const max = Math.max(1, ...values);
  return (
    <span className="minibars" aria-hidden="true">
      {values.map((v, i) => (
        <span key={i} className="mb-track">
          <motion.span className={`mb-fill${i === values.length - 1 ? ' last' : ''}`} initial={false}
            animate={{ height: `${Math.max(4, (v / max) * 100)}%` }} transition={{ duration: 0.6, ease: EASE }} />
        </span>
      ))}
    </span>
  );
}

export function Spark({ values }: { values: number[] }) {
  const pts = values.length > 1 ? values : [0, ...values, 0];
  const lo = Math.min(...pts), hi = Math.max(...pts, lo + 1);
  const xy = pts.map((v, i) => [4 + (i * 76) / (pts.length - 1), 34 - ((v - lo) / (hi - lo)) * 28] as const);
  const d = xy.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');
  const end = xy[xy.length - 1];
  return (
    <svg viewBox="0 0 84 40" className="spark" aria-hidden="true">
      <path d={`${d} L80 40 L4 40 Z`} className="spark-area" />
      <path d={d} className="spark-line" />
      <circle cx={end[0]} cy={end[1]} r={3.2} className="spark-dot" />
    </svg>
  );
}

export function MiniRing({ share }: { share: number }) {
  return (
    <span className="miniring" aria-hidden="true">
      <svg viewBox="0 0 44 44">
        <circle cx="22" cy="22" r="17" className="mr-track" />
        <motion.circle cx="22" cy="22" r="17" className="mr-fill" initial={{ pathLength: 0 }}
          animate={{ pathLength: Math.min(1, Math.max(0, share)) }} transition={{ duration: 1.2, ease: EASE }} />
      </svg>
      <b>{Math.round(share * 100)}%</b>
    </span>
  );
}

export function Equaliser({ values }: { values: number[] }) {
  const max = Math.max(1, ...values);
  return (
    <span className="eqz" aria-hidden="true">
      {values.map((v, i) => (
        <span key={i} className="eqz-track">
          <motion.span className={`eqz-fill${i === values.length - 1 ? ' last' : ''}`} initial={false}
            animate={{ height: `${Math.max(6, (v / max) * 100)}%` }} transition={{ duration: 0.6, ease: EASE }} />
        </span>
      ))}
    </span>
  );
}

/** Half-circle gauge: one tweened value drives arc and knob. */
export function Gauge({ value, label }: { value: number; label: string }) {
  const v = Math.min(100, Math.max(0, value));
  const a = Math.PI - (v / 100) * Math.PI;
  const kx = 120 + 90 * Math.cos(a), ky = 125 - 90 * Math.sin(a);
  return (
    <div className="gauge">
      <svg viewBox="0 0 240 136" role="img" aria-label={`${label}: ${Math.round(v)}%`}>
        {Array.from({ length: 31 }, (_, i) => {
          const t = Math.PI - (i / 30) * Math.PI, r2 = i % 5 === 0 ? 113 : 109;
          return <line key={i} x1={120 + 104 * Math.cos(t)} y1={125 - 104 * Math.sin(t)} x2={120 + r2 * Math.cos(t)} y2={125 - r2 * Math.sin(t)}
            className={`g-tick${i / 30 <= v / 100 ? ' lit' : ''}`} />;
        })}
        <path d="M30 125 A90 90 0 0 1 210 125" className="g-track" />
        <motion.path d="M30 125 A90 90 0 0 1 210 125" className="g-fill" initial={{ pathLength: 0 }} animate={{ pathLength: v / 100 }} transition={{ duration: 1.4, ease: EASE }} />
        <motion.circle r={10} className="g-knob" initial={false} animate={{ cx: kx, cy: ky }} transition={{ duration: 1.4, ease: EASE }} />
      </svg>
      <div className="g-read"><b><Count value={v} format={(n) => `${Math.round(n)}%`} /></b><small>{label}</small></div>
    </div>
  );
}

/** Donut of order outcomes; hovering a legend row highlights its arc. */
export function Donut({ parts, total, focus, setFocus }: {
  parts: { label: string; value: number; color: string }[]; total: number; focus: number; setFocus: (i: number) => void;
}) {
  let acc = 0;
  const GAP = total > 0 ? 1.2 : 0;
  return (
    <svg viewBox="0 0 160 160" className="donut" role="img" aria-label="Order outcomes">
      <circle cx="80" cy="80" r="62" className="d-track" />
      {parts.map((p, i) => {
        const len = total ? (p.value / total) * 100 : 0;
        const start = acc; acc += len;
        if (len <= 0) return null;
        return (
          <motion.circle key={p.label} cx="80" cy="80" r="62" fill="none" strokeWidth={20} stroke={p.color}
            style={{ originX: '50%', originY: '50%' }}
            onPointerEnter={() => setFocus(i)} onPointerLeave={() => setFocus(-1)}
            initial={false}
            animate={{ pathLength: Math.max(0, len - GAP) / 100, rotate: -90 + (start + GAP / 2) * 3.6, opacity: focus < 0 || focus === i ? 1 : 0.3 }}
            transition={{ duration: 0.8, ease: EASE }} />
        );
      })}
    </svg>
  );
}
