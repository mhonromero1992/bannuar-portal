import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Link } from 'react-router';
import { fmtDate, fmtMoney, todayManila } from '../lib/format';
import { roundTo, type ThirteenthPiece, type ThirteenthRow } from '../lib/pay';

/**
 * The 13th month as a timeline: one row per employee, one bar for each stretch at a post and rate,
 * placed on the year by its dates. The list view is this chart's table twin: every figure here is
 * also there, so nothing hides behind a hover.
 *
 * Colour follows the post (the chart method's validated categorical slots 1 to 6; slot 1 is the
 * documented blue one step darker so its white label reads at 5.4:1). Posts are given colours in
 * name order over the whole year, so searching never repaints a post. Past six posts the bars share
 * one blue and the legend picks a post out instead. A stretch that cannot be worked out yet wears
 * the status red with a mark and says why. The 13th month cutoffs paid with their own pay (from
 * October) is not a post and not part of the payout: it wears a neutral slate, dotted.
 */
type Slot = { fill: string; ink: string };
const SLOTS: Slot[] = [
  { fill: '#256abf', ink: '#ffffff' },
  { fill: '#eb6834', ink: '#0b0b0b' },
  { fill: '#1baf7a', ink: '#0b0b0b' },
  { fill: '#eda100', ink: '#0b0b0b' },
  { fill: '#e87ba4', ink: '#0b0b0b' },
  { fill: '#008300', ink: '#ffffff' },
];
const PROBLEM: Slot = { fill: '#d03b3b', ink: '#ffffff' };
const IN_CUTOFF: Slot = { fill: '#8a97a8', ink: '#0d1a2b' };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY = 86400000;
const utc = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));

/** Each post of the year with its colour, or one shared colour past six posts. */
export function postColours(rows: ThirteenthRow[]): { posts: { id: string; name: string; slot: Slot }[]; shared: boolean } {
  const names = new Map<string, string>();
  for (const r of rows) for (const p of r.pieces) if (p.kind !== 'in_cutoff' && !names.has(p.site_id)) names.set(p.site_id, p.post);
  const sorted = [...names.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const shared = sorted.length > SLOTS.length;
  return { shared, posts: sorted.map(([id, name], i) => ({ id, name, slot: shared ? SLOTS[0] : SLOTS[i] })) };
}

/** "Demo Post · Main Gate" → "Main Gate", for a bar too short for the whole name. */
const shortName = (post: string) => post.split(' · ').pop() ?? post;

const measurers: Record<number, CanvasRenderingContext2D | null> = {};
function textWidth(text: string, weight: number): number {
  if (!(weight in measurers)) {
    const ctx = document.createElement('canvas').getContext('2d');
    if (ctx) ctx.font = `${weight} 12px ${getComputedStyle(document.body).fontFamily || 'system-ui'}`;
    measurers[weight] = ctx;
  }
  const ctx = measurers[weight];
  return ctx ? ctx.measureText(text).width : text.length * 7;
}

/** "₱5.2K", "₱11K": the share again when the whole figure does not fit the bar. */
const compactMoney = (v: number) => (v >= 1000 ? `₱${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}K` : `₱${Math.round(v)}`);

/**
 * What fits on the bar, 8px in from each end: the stretch's pro-rated 13th month first, then its
 * post (whole, then short), then the share alone, then a compact share; nothing when even that does
 * not fit (the tooltip and the list still have it).
 */
function labelFor(p: ThirteenthPiece, px: number): { amount: string; post: string; tight: boolean } {
  const room = px - 16;
  const amounts = p.problem ? ['Not yet'] : [fmtMoney(p.share)];
  for (const amount of amounts) {
    const a = textWidth(amount, 700);
    if (a > room) continue;
    for (const post of p.kind === 'in_cutoff' ? [p.post.toLowerCase(), 'paid'] : [p.post, shortName(p.post)]) {
      if (a + 6 + textWidth(`· ${post}`, 520) <= room) return { amount, post, tight: false };
    }
    return { amount, post: '', tight: false };
  }
  // a short stretch: the compact share, 4px in from each end
  if (!p.problem) {
    const compact = compactMoney(p.share);
    if (textWidth(compact, 700) + 8 <= px) return { amount: compact, post: '', tight: true };
  }
  return { amount: '', post: '', tight: false };
}

function describe(r: ThirteenthRow, p: ThirteenthPiece): string {
  const when = `${fmtDate(p.from)} to ${fmtDate(p.to)}`;
  if (p.problem) return `${r.person.name}, ${p.post}, ${when}: not worked out yet. ${p.problem}.`;
  if (p.kind === 'in_cutoff') return `${r.person.name}, ${when}, paid with ${p.cutoffs} published ${p.cutoffs === 1 ? 'cutoff' : 'cutoffs'}, not in the payout, 13th month ${fmtMoney(p.share)}`;
  const source = p.kind === 'released'
    ? `released by ${p.cutoffs} published ${p.cutoffs === 1 ? 'cutoff' : 'cutoffs'}`
    : `projected, ${roundTo(p.days, 2)} duty days${p.rate === null ? '' : ` at ${fmtMoney(p.rate)} an hour`}`;
  return `${r.person.name}, ${p.post}, ${when}, ${source}, 13th month ${fmtMoney(p.share)}`;
}

interface Tip { row: ThirteenthRow; piece: ThirteenthPiece; slot: Slot; x: number; y: number }

export function ThirteenthTimeline({ year, rows, allRows, open, onToggle, renderBreakdown, stale }: {
  year: number;
  /** the rows shown (after the search) */
  rows: ThirteenthRow[];
  /** every row of the year, so a post keeps its colour whatever the search */
  allRows: ThirteenthRow[];
  open: string | null;
  onToggle: (personId: string) => void;
  renderBreakdown: (r: ThirteenthRow) => ReactNode;
  stale?: boolean;
}) {
  const { posts, shared } = useMemo(() => postColours(allRows), [allRows]);
  const slotOf = useMemo(() => new Map(posts.map((p) => [p.id, p.slot])), [posts]);
  const [focusPost, setFocusPost] = useState<string | null>(null);
  const [hoverPost, setHoverPost] = useState<string | null>(null);
  const picked = hoverPost ?? focusPost;
  const [tip, setTip] = useState<Tip | null>(null);
  const figRef = useRef<HTMLElement>(null);
  const axisRef = useRef<HTMLDivElement>(null);
  const [trackPx, setTrackPx] = useState(0);
  const hasProblems = rows.some((r) => r.problems.length);
  const hasProjected = rows.some((r) => r.pieces.some((p) => p.kind === 'projected'));
  const hasInCutoff = rows.some((r) => r.pieces.some((p) => p.kind === 'in_cutoff'));

  useLayoutEffect(() => {
    const el = axisRef.current;
    if (!el) return;
    const measure = () => setTrackPx(el.getBoundingClientRect().width);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => setFocusPost((p) => (p && slotOf.has(p) ? p : null)), [slotOf]);
  // a tooltip never floats away from its bar: any scroll (the page or the chart) puts it away
  useEffect(() => {
    if (!tip) return;
    const away = () => setTip(null);
    window.addEventListener('scroll', away, true);
    window.addEventListener('resize', away);
    return () => {
      window.removeEventListener('scroll', away, true);
      window.removeEventListener('resize', away);
    };
  }, [tip]);

  const start = Date.UTC(year, 0, 1);
  const days = (Date.UTC(year + 1, 0, 1) - start) / DAY;
  const pct = (d: string) => ((utc(d) - start) / DAY / days) * 100;
  const monthStart = MONTHS.map((_, m) => ((Date.UTC(year, m, 1) - start) / DAY / days) * 100);
  const today = todayManila();
  const todayPct = today.startsWith(String(year)) ? ((utc(today) - start + DAY / 2) / DAY / days) * 100 : null;

  // month hairlines (and today) drawn once as the tracks' background: no extra elements per row
  const grid = useMemo(() => {
    const stops = ['transparent 0'];
    const line = (p: number, colour: string, half: number) => stops.push(
      `transparent calc(${p}% - ${half}px)`, `${colour} calc(${p}% - ${half}px)`, `${colour} calc(${p}% + ${half}px)`, `transparent calc(${p}% + ${half}px)`,
    );
    for (const p of monthStart.slice(1)) {
      if (todayPct !== null && Math.abs(p - todayPct) < 0.4) continue;
      line(p, 'var(--tl-grid)', 0.5);
    }
    if (todayPct !== null) line(todayPct, 'var(--tl-today)', 0.75);
    return `linear-gradient(to right, ${stops.join(', ')})`;
  }, [monthStart.join(), todayPct]); // eslint-disable-line react-hooks/exhaustive-deps

  const show = (el: HTMLElement, row: ThirteenthRow, piece: ThirteenthPiece, slot: Slot) => {
    const fig = figRef.current?.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    if (!fig) return;
    const x = Math.min(Math.max(b.left + b.width / 2 - fig.left, 130), fig.width - 130);
    setTip({ row, piece, slot, x, y: b.top - fig.top + 6 });
  };

  return (
    <figure ref={figRef} className={`tl${stale ? ' is-stale' : ''}`} aria-labelledby="tl-title" aria-busy={stale || undefined}>
      <figcaption className="tl-head">
        <div>
          <h2 id="tl-title">Where each employee worked in {year}</h2>
          <p className="muted small">Each bar is a stretch at one post, marked with its 13th month: solid for basic pay that published cutoffs released, outlined and striped for days not paid yet, projected from the assignment{hasInCutoff ? ', and slate for what cutoffs already paid with their own pay, which the payout leaves out' : ''}. The payout is at the right. Point at a bar for its dates, or open "How" for the working.</p>
        </div>
        <div className="tl-legend" role="group" aria-label={shared ? 'Pick out a post' : 'Posts'}>
          {posts.map((p) => (
            <button
              key={p.id}
              type="button"
              className="tl-key"
              aria-pressed={focusPost === p.id}
              onClick={() => setFocusPost(focusPost === p.id ? null : p.id)}
              onPointerEnter={() => setHoverPost(p.id)}
              onPointerLeave={() => setHoverPost(null)}
            >
              <span className="tl-swatch" style={{ background: p.slot.fill }} aria-hidden="true" />{p.name}
            </button>
          ))}
          <span className="tl-key is-static"><span className="tl-swatch tl-swatch--released" aria-hidden="true" />Released</span>
          {hasProjected && <span className="tl-key is-static"><span className="tl-swatch tl-swatch--projected" aria-hidden="true" />Projected</span>}
          {hasInCutoff && <span className="tl-key is-static"><span className="tl-swatch tl-swatch--cutoff" aria-hidden="true" />Paid with each cutoff</span>}
          {hasProblems && <span className="tl-key is-static"><span className="tl-swatch tl-swatch--problem" aria-hidden="true">!</span>Needs a rate or rule</span>}
          {todayPct !== null && <span className="tl-key is-static"><span className="tl-swatch tl-swatch--today" aria-hidden="true" />Today</span>}
        </div>
      </figcaption>
      <div className="tl-scroll">
        <div className="tl-inner" style={{ '--tl-grid-bg': grid } as CSSProperties}>
          <div className="tl-axis" aria-hidden="true">
            <span className="tl-who label">Employee</span>
            <div className="tl-track tl-track--axis" ref={axisRef}>
              {MONTHS.map((m, i) => (
                <span key={m} className="tl-month" style={{ left: `${monthStart[i]}%`, width: `${(i < 11 ? monthStart[i + 1] : 100) - monthStart[i]}%` }}>{m}</span>
              ))}
              {todayPct !== null && <span className="tl-today" style={{ left: `${todayPct}%` }} />}
            </div>
            <span className="label tl-amount">Payout</span>
            <span />
          </div>
          <ul className="tl-rows">
            {rows.map((r) => {
              const isOpen = open === r.person.id;
              return (
                <li key={r.person.id} className={`tl-row${isOpen ? ' is-open' : ''}`}>
                  <div className="tl-line">
                    <div className="tl-who">
                      <Link className="cell-main" to={`/employees/${r.person.id}?tab=deployment`}>{r.person.name}</Link>
                      <span className="cell-sub tabular">{r.person.employee_no}</span>
                    </div>
                    <div className="tl-track">
                      {r.pieces.map((p, i) => {
                        const slot = p.problem ? PROBLEM : p.kind === 'in_cutoff' ? IN_CUTOFF : slotOf.get(p.site_id) ?? SLOTS[0];
                        const left = pct(p.from);
                        const width = Math.max(pct(p.to) + (100 / days) - left, 0);
                        const px = (width / 100) * trackPx - 2;
                        const dim = picked !== null && p.site_id !== picked;
                        const label = dim ? { amount: '', post: '', tight: false } : labelFor(p, px - (p.problem ? 20 : 0));
                        return (
                          <button
                            key={`${p.from}-${i}`}
                            type="button"
                            className={`tl-bar${p.kind === 'projected' ? ' is-projected' : ''}${p.kind === 'in_cutoff' ? ' is-cutoff' : ''}${dim ? ' is-dim' : ''}${picked === p.site_id ? ' is-picked' : ''}`}
                            style={{ left: `calc(${left}% + 1px)`, width: `calc(${width}% - 2px)`, '--bar': slot.fill, '--bar-ink': slot.ink } as CSSProperties}
                            aria-label={describe(r, p)}
                            aria-expanded={isOpen}
                            onClick={() => onToggle(r.person.id)}
                            onPointerEnter={(e) => show(e.currentTarget, r, p, slot)}
                            onPointerLeave={() => setTip(null)}
                            onFocus={(e) => show(e.currentTarget, r, p, slot)}
                            onBlur={() => setTip(null)}
                          >
                            <span className={`tl-mark${label.tight ? ' is-tight' : ''}`}>
                              {p.problem && <span className="tl-flag" aria-hidden="true">!</span>}
                              {label.amount && <b className="tl-amt">{label.amount}</b>}
                              {label.post && <span className="tl-post">· {label.post}</span>}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                    <div className="tl-amount">
                      {r.problems.length ? <span className="badge bad">Not yet</span> : <b className="tabular">{fmtMoney(r.amount)}</b>}
                    </div>
                    <button className="link-btn" type="button" aria-expanded={isOpen} onClick={() => onToggle(r.person.id)}>{isOpen ? 'Hide' : 'How'}</button>
                  </div>
                  {isOpen && <div className="tl-more">{renderBreakdown(r)}</div>}
                </li>
              );
            })}
          </ul>
        </div>
      </div>
      {tip && (
        // the bar's own accessible name says the same, so screen readers skip this copy
        <div className="tl-tip" aria-hidden="true" style={{ left: tip.x, top: tip.y }}>
          <span className="tl-tip-value">{tip.piece.problem ? 'Not worked out yet' : fmtMoney(tip.piece.share)}<small>{tip.piece.problem ? '' : ' 13th month'}</small></span>
          <span className="tl-tip-post"><i style={{ background: tip.slot.fill }} aria-hidden="true" />{tip.piece.post}</span>
          <span>{fmtDate(tip.piece.from)} to {fmtDate(tip.piece.to)} · {roundTo(tip.piece.months, 2)} {tip.piece.months === 1 ? 'month' : 'months'}</span>
          {tip.piece.problem ? <span className="tl-tip-problem">{tip.piece.problem}</span> : tip.piece.kind === 'released' ? (
            <span>Released by {tip.piece.cutoffs} published {tip.piece.cutoffs === 1 ? 'cutoff' : 'cutoffs'} · basic pay {fmtMoney(tip.piece.basic)}</span>
          ) : tip.piece.kind === 'in_cutoff' ? (
            <span>Paid with {tip.piece.cutoffs} published {tip.piece.cutoffs === 1 ? 'cutoff' : 'cutoffs'}, not in the payout · basic pay {fmtMoney(tip.piece.basic)}</span>
          ) : (
            <span>Projected: {roundTo(tip.piece.days, 2)} duty days{tip.piece.rate === null ? '' : ` at ${fmtMoney(tip.piece.rate)} an hour`} · basic pay {fmtMoney(tip.piece.basic)}</span>
          )}
          <span className="tl-tip-who">{tip.row.person.name}</span>
        </div>
      )}
    </figure>
  );
}
