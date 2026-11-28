import { Fragment, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { supabase } from '../lib/supabase';
import { useAuth } from '../lib/auth';
import { errorText, fmtDate, fmtMoney, todayManila } from '../lib/format';
import { useAreas, useWageRegions } from '../lib/refs';
import { inForce, LABOR_CODE, PREMIUM_DAYS, WEEKDAYS, weekday, type PremiumRates } from '../lib/pay';
import { Badge, Dialog, Empty, ErrorState, Loading, SelectField, TextField, useToast } from '../ui/kit';

/**
 * The pay settings Bannuar asked for (November 2026): each region's minimum wage, the tables of
 * overtime, rest-day and holiday rates and the areas they cover, the night differential and the
 * month from which each cutoff pays its own 13th month, the holiday calendar, and the employee types
 * with their allowances. Payroll edits them; HR and operations read them.
 */

export const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const pct = (n: number | string) => `${Number(n).toFixed(Number(n) % 1 ? 2 : 0)}%`;
type Area = { id: string; name: string; is_active: boolean; wage_region_id?: string | null };

/* ---------------------------------------------------------------- the Wages and premiums tab */
export function WagesAndPremiums() {
  return (
    <div className="stack" style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}>
      <RegionalWages />
      <PremiumTables />
      <NightAndThirteenth />
    </div>
  );
}

function RegionalWages() {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const regions = useWageRegions();
  const areas = useAreas();
  const [open, setOpen] = useState<string | null>(null);
  const today = todayManila();
  const refresh = () => qc.invalidateQueries({ queryKey: ['wage-regions'] });
  const add = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const f = Object.fromEntries(new FormData(form)) as Record<string, string>;
    if (!f.wage_region_id || !f.effective_from || !(Number(f.daily_wage) > 0)) return toast('Choose the region, the first day and a daily wage above 0.', 'error');
    const { error } = await supabase.from('regional_wages').insert({ wage_region_id: f.wage_region_id, effective_from: f.effective_from, daily_wage: Number(f.daily_wage), wage_order: f.wage_order.trim() || null });
    if (error) return toast(error.code === '23505' ? 'This region already has a wage from that day.' : errorText(error), 'error');
    form.reset();
    refresh();
    toast('Minimum wage added.');
  };
  const addRegion = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const name = String(new FormData(form).get('name') ?? '').trim();
    if (!name) return toast('Enter the region\'s name.', 'error');
    const { error } = await supabase.from('wage_regions').insert({ name, sort_order: 200 });
    if (error) return toast(error.code === '23505' ? 'A region with this name exists.' : errorText(error), 'error');
    form.reset();
    refresh();
    toast('Region added.');
  };
  const remove = async (id: string) => {
    if (!confirm('Remove this minimum wage? Cutoffs worked out again will use the one before it.')) return;
    const { error } = await supabase.from('regional_wages').delete().eq('id', id);
    if (error) return toast(errorText(error), 'error');
    refresh();
  };
  const areaNames = (id: string) => ((areas.data ?? []) as Area[]).filter((a) => a.wage_region_id === id).map((a) => a.name);
  return (
    <div className="grid grid-2">
      <div className="panel">
        <div className="panel-head"><h2>Minimum wages by region</h2></div>
        <p className="muted small" style={{ padding: '0 16px 12px' }}>The basic rate of a post with no hourly rate of its own (and no client rate) is its region's daily minimum wage ÷ 8 an hour, and janitors are always paid it. Each wage order applies from its first day, so the months before keep the old wage. A post's region is its own, else its area's (Areas tab).</p>
        {regions.isLoading ? <Loading /> : regions.error ? <ErrorState error={errorText(regions.error)} retry={() => regions.refetch()} /> : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Region</th><th className="num">A day</th><th className="num">An hour</th><th>From</th><th /></tr></thead>
              <tbody>{(regions.data ?? []).map((r) => {
                const now = inForce(r.wages, today);
                const next = r.wages.filter((w) => w.effective_from > today).at(-1);
                const used = areaNames(r.id);
                return (
                  <Fragment key={r.id}>
                    <tr>
                      <td><b>{r.name}</b>{used.length > 0 && <span className="cell-sub">{used.join(', ')}</span>}</td>
                      <td className="num">{now ? fmtMoney(now.daily_wage) : <span className="muted">Not set</span>}</td>
                      <td className="num">{now ? fmtMoney(Number(now.daily_wage) / 8) : ''}</td>
                      <td className="tabular">{now ? fmtDate(now.effective_from) : ''}{now?.wage_order && <span className="cell-sub">{now.wage_order}</span>}{next && <span className="cell-sub">{fmtMoney(next.daily_wage)} from {fmtDate(next.effective_from)}</span>}</td>
                      <td>{r.wages.length > 0 && <button className="link-btn" type="button" aria-expanded={open === r.id} onClick={() => setOpen(open === r.id ? null : r.id)}>{open === r.id ? 'Hide' : 'History'}</button>}</td>
                    </tr>
                    {open === r.id && r.wages.map((w) => (
                      <tr key={w.id} className="is-sub">
                        <td className="muted small">{w.wage_order ?? 'Wage order'}</td>
                        <td className="num">{fmtMoney(w.daily_wage)}</td>
                        <td className="num">{fmtMoney(Number(w.daily_wage) / 8)}</td>
                        <td className="tabular">{fmtDate(w.effective_from)}</td>
                        <td>{can.payroll && <button className="link-btn" type="button" onClick={() => remove(w.id)}>Remove</button>}</td>
                      </tr>
                    ))}
                  </Fragment>
                );
              })}</tbody>
            </table>
          </div>
        )}
      </div>
      {can.payroll && (
        <div className="stack">
          <form className="panel panel-pad form" onSubmit={add}>
            <h2>Add a minimum wage</h2>
            <SelectField label="Region" name="wage_region_id" placeholder="Choose a region" options={(regions.data ?? []).map((r) => ({ value: r.id, label: r.name }))} />
            <div className="form-row">
              <TextField label="From" name="effective_from" type="date" />
              <TextField label="Daily minimum wage (₱)" name="daily_wage" type="number" min="0.01" step="0.01" />
            </div>
            <TextField label="Wage order" name="wage_order" optional placeholder="RB-I-24" hint="From the region's wage board. Use the rate for non-agriculture workers." />
            <div className="form-foot"><button className="btn" type="submit">Add the wage</button></div>
          </form>
          <form className="panel panel-pad form" onSubmit={addRegion}>
            <h2>Add a region</h2>
            <TextField label="Name" name="name" placeholder="Negros Island Region" hint="Or part of a region with a wage of its own, such as a province." />
            <div className="form-foot"><button className="btn btn-line" type="submit">Add the region</button></div>
          </form>
        </div>
      )}
    </div>
  );
}

type Table = PremiumRates & { id: string; name: string; is_default: boolean; area_ids: string[]; notes: string | null };

export function usePremiumTables() {
  return useQuery({
    queryKey: ['premium-rates'],
    queryFn: async () => {
      const { data, error } = await supabase.from('premium_rates').select('*').order('is_default', { ascending: false }).order('name');
      if (error) throw error;
      return data as Table[];
    },
  });
}

function PremiumTables() {
  const { can } = useAuth();
  const q = usePremiumTables();
  const areas = useAreas();
  const [editing, setEditing] = useState<Table | 'new' | null>(null);
  const areaName = (id: string) => ((areas.data ?? []) as Area[]).find((a) => a.id === id)?.name ?? 'An area';
  return (
    <div className="panel">
      <div className="panel-head">
        <h2>Overtime, rest-day and holiday rates</h2>
        {can.payroll && <button className="btn btn-sm" type="button" onClick={() => setEditing('new')}>Add a table for some areas</button>}
      </div>
      <p className="muted small" style={{ padding: '0 16px 12px' }}>A percentage of the hourly rate, for the first 8 hours of a duty and for its overtime. The standard table covers every area no other table names; another table covers only the areas picked for it. Pay rules use these through <span className="code">ot_rate</span>, <span className="code">holiday_premium</span> and <span className="code">restday_premium</span>. Night differential is the same in every area (below).</p>
      {q.isLoading ? <Loading /> : q.error ? <ErrorState error={errorText(q.error)} retry={() => q.refetch()} /> : (
        <div className="grid grid-2" style={{ padding: '0 16px 16px' }}>
          {(q.data ?? []).map((t) => (
            <section key={t.id} className="callout" aria-label={t.name}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <b>{t.name} {t.is_default && t.name.trim().toLowerCase() !== 'standard' && <Badge tone="info">Standard</Badge>}</b>
                <button className="link-btn" type="button" onClick={() => setEditing(t)}>{can.payroll ? 'Edit' : 'View'}</button>
              </div>
              <p className="small muted" style={{ margin: '2px 0 8px' }}>{t.is_default ? 'Every area no other table names' : t.area_ids.length ? t.area_ids.map(areaName).join(', ') : 'No area yet'}</p>
              <table className="table">
                <thead><tr><th>Duty on</th><th className="num">First 8 hours</th><th className="num">Overtime</th></tr></thead>
                <tbody>
                  <tr><td>An ordinary day</td><td className="num">100%</td><td className="num">{pct(t.overtime)}</td></tr>
                  {PREMIUM_DAYS.map((d) => <tr key={d.kind}><td>{d.label}</td><td className="num">{pct(t[d.first] as number)}</td><td className="num">{pct(t[d.ot] as number)}</td></tr>)}
                </tbody>
              </table>
              {t.notes && <p className="small muted" style={{ margin: '8px 0 0' }}>{t.notes}</p>}
            </section>
          ))}
        </div>
      )}
      <Dialog open={Boolean(editing)} title={editing === 'new' ? 'Add a table of rates' : `Rates · ${(editing as Table | null)?.name ?? ''}`} onClose={() => setEditing(null)} wide>
        {editing && <PremiumForm table={editing === 'new' ? undefined : editing} tables={q.data ?? []} onDone={() => setEditing(null)} />}
      </Dialog>
    </div>
  );
}

const RATE_KEYS = ['overtime', ...PREMIUM_DAYS.flatMap((d) => [d.first, d.ot])] as (keyof PremiumRates)[];

function PremiumForm({ table, tables, onDone }: { table?: Table; tables: Table[]; onDone: () => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const areas = useAreas();
  const readOnly = !can.payroll;
  const [name, setName] = useState(table?.name ?? '');
  const [notes, setNotes] = useState(table?.notes ?? '');
  const [picked, setPicked] = useState<string[]>(table?.area_ids ?? []);
  const [rates, setRates] = useState<Record<string, string>>(() => Object.fromEntries(RATE_KEYS.map((k) => [k, String(table ? table[k] : LABOR_CODE[k])])));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const elsewhere = new Map(tables.filter((t) => t.id !== table?.id && !t.is_default).flatMap((t) => t.area_ids.map((a) => [a, t.name] as const)));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return setError('Give the table a name, for example the areas or the contract it is for.');
    const values = Object.fromEntries(RATE_KEYS.map((k) => [k, Number(rates[k])]));
    if (Object.values(values).some((v) => !(v >= 100 && v <= 1000))) return setError('Each rate is a percentage from 100 to 1000.');
    if (!table?.is_default && !picked.length) return setError('Pick the areas this table covers.');
    const row = { name: name.trim(), notes: notes.trim() || null, area_ids: table?.is_default ? [] : picked, ...values };
    setBusy(true);
    const res = table ? await supabase.from('premium_rates').update(row).eq('id', table.id) : await supabase.from('premium_rates').insert(row);
    setBusy(false);
    if (res.error) return setError(errorText(res.error));
    qc.invalidateQueries({ queryKey: ['premium-rates'] });
    toast('Rates saved.');
    onDone();
  };
  const remove = async () => {
    if (!table || !confirm(`Delete the table ${table.name}? Its areas go back to the standard table.`)) return;
    const { error: err } = await supabase.from('premium_rates').delete().eq('id', table.id);
    if (err) return setError(errorText(err));
    qc.invalidateQueries({ queryKey: ['premium-rates'] });
    toast('Table deleted.');
    onDone();
  };
  const rateInput = (k: keyof PremiumRates, label: string) => (
    <input className="input" style={{ width: 96 }} type="number" min="100" max="1000" step="0.01" aria-label={label} value={rates[k]} onChange={(e) => setRates({ ...rates, [k]: e.target.value })} />
  );
  return (
    <form className="form" onSubmit={submit} noValidate>
      {error && <p className="form-error" role="alert">{error}</p>}
      <fieldset disabled={readOnly} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }} className="stack">
        <TextField label="Name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Metro Manila contracts" />
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Duty on</th><th>First 8 hours (%)</th><th>Overtime (%)</th></tr></thead>
            <tbody>
              <tr><td>An ordinary day</td><td className="muted">100</td><td>{rateInput('overtime', 'Overtime on an ordinary day (%)')}</td></tr>
              {PREMIUM_DAYS.map((d) => (
                <tr key={d.kind}><td>{d.label}</td><td>{rateInput(d.first, `${d.label}, first 8 hours (%)`)}</td><td>{rateInput(d.ot, `${d.label}, overtime (%)`)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="muted small" style={{ margin: 0 }}>The Labor Code's rates: overtime 125%; rest day and special day 130% (overtime 169%); special day on a rest day 150% (195%); regular holiday 200% (260%); regular holiday on a rest day 260% (338%). {!readOnly && <button className="link-btn" type="button" onClick={() => setRates(Object.fromEntries(RATE_KEYS.map((k) => [k, String(LABOR_CODE[k])])))}>Use them</button>}</p>
        {table?.is_default ? <p className="callout">The standard table covers every area no other table names.</p> : (
          <div className="field">
            <span className="label">Areas this table covers</span>
            <div className="stack" style={{ gap: 4 }}>
              {((areas.data ?? []) as Area[]).filter((a) => a.is_active || picked.includes(a.id)).map((a) => (
                <label key={a.id} className="check">
                  <input type="checkbox" checked={picked.includes(a.id)} disabled={elsewhere.has(a.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, a.id] : picked.filter((x) => x !== a.id))} />
                  {a.name}{elsewhere.has(a.id) && <span className="muted small"> · in {elsewhere.get(a.id)}</span>}
                </label>
              ))}
            </div>
          </div>
        )}
        <TextField label="Notes" optional value={notes} onChange={(e) => setNotes(e.target.value)} />
      </fieldset>
      {!readOnly && (
        <div className="form-foot">
          {table && !table.is_default && <button className="btn btn-ghost" type="button" onClick={remove}>Delete the table</button>}
          <button className="btn" type="submit" aria-busy={busy}>Save the rates</button>
        </div>
      )}
    </form>
  );
}

export function usePaySettings() {
  return useQuery({
    queryKey: ['pay-settings'],
    queryFn: async () => {
      const { data, error } = await supabase.from('pay_settings').select('night_diff_pct,thirteenth_cutoff_month,updated_at').limit(1);
      if (error) throw error;
      return (data?.[0] ?? { night_diff_pct: 10, thirteenth_cutoff_month: 10, updated_at: null }) as { night_diff_pct: number; thirteenth_cutoff_month: number | null; updated_at: string | null };
    },
  });
}

function NightAndThirteenth() {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const q = usePaySettings();
  const [busy, setBusy] = useState(false);
  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    const nd = Number(f.night_diff_pct);
    if (!(nd >= 0 && nd <= 100)) return toast('Night differential is a percentage from 0 to 100.', 'error');
    setBusy(true);
    const { error } = await supabase.from('pay_settings').update({ night_diff_pct: nd, thirteenth_cutoff_month: f.thirteenth_cutoff_month ? Number(f.thirteenth_cutoff_month) : null }).eq('id', true);
    setBusy(false);
    if (error) return toast(errorText(error), 'error');
    qc.invalidateQueries({ queryKey: ['pay-settings'] });
    toast('Saved.');
  };
  if (q.isLoading) return <Loading />;
  if (q.error || !q.data) return <ErrorState error={errorText(q.error)} retry={() => q.refetch()} />;
  const m = q.data.thirteenth_cutoff_month;
  return (
    <form className="panel panel-pad form" onSubmit={save} key={`${q.data.night_diff_pct}-${m}`}>
      <h2>Night differential and the 13th month</h2>
      <fieldset disabled={!can.payroll} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }} className="stack">
        <div className="form-row">
          <TextField label="Night differential (%)" name="night_diff_pct" type="number" min="0" max="100" step="0.01" defaultValue={String(q.data.night_diff_pct)} hint="The same in every area. Pay rules use it as nd_rate; who earns it is the rule's own setting." />
          <SelectField label="Each cutoff pays its own 13th month from" name="thirteenth_cutoff_month" optional placeholder="Never: all of it in the payout" defaultValue={m ? String(m) : ''} options={MONTHS.map((x, i) => ({ value: String(i + 1), label: x }))} />
        </div>
        <p className="muted small" style={{ margin: 0 }}>
          {m && m > 1
            ? <>The year's 13th month payout covers January to {MONTHS[m - 2]}. From {MONTHS[m - 1]}, every cutoff (the 15th and the 30th) adds <b>13th month pay</b>: a twelfth of its own basic pay. A cutoff published without it stays in the payout, so nothing is paid twice or missed.</>
            : m === 1 ? <>Every cutoff of the year adds <b>13th month pay</b>, a twelfth of its own basic pay; there is no payout.</>
            : <>All of the 13th month is paid in the year's payout.</>}
        </p>
      </fieldset>
      {can.payroll && <div className="form-foot"><button className="btn" type="submit" aria-busy={busy}>Save</button></div>}
    </form>
  );
}

/* ---------------------------------------------------------------- the Holidays tab */
const pad = (n: number) => String(n).padStart(2, '0');
/** Easter Sunday (the Gregorian computus), for Maundy Thursday and Good Friday. */
function easter(y: number): string {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  return `${y}-${pad(month)}-${pad(((h + l - 7 * m + 114) % 31) + 1)}`;
}
const shift = (d: string, n: number) => new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)) + n)).toISOString().slice(0, 10);
/**
 * The holidays a year has by law (RA 9849 and RA 10966): the regular holidays with fixed or
 * computed dates, and the special days set by law. Eid'l Fitr and Eid'l Adha, and any day a
 * proclamation moves or adds, are entered by hand.
 */
export function holidaysByLaw(y: number): { day: string; name: string; kind: 'regular' | 'special' }[] {
  const e = easter(y);
  const lastMondayOfAugust = (() => { const d = new Date(Date.UTC(y, 8, 0)); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); })();
  return [
    { day: `${y}-01-01`, name: 'New Year\'s Day', kind: 'regular' },
    { day: shift(e, -3), name: 'Maundy Thursday', kind: 'regular' },
    { day: shift(e, -2), name: 'Good Friday', kind: 'regular' },
    { day: `${y}-04-09`, name: 'Araw ng Kagitingan', kind: 'regular' },
    { day: `${y}-05-01`, name: 'Labor Day', kind: 'regular' },
    { day: `${y}-06-12`, name: 'Independence Day', kind: 'regular' },
    { day: `${y}-08-21`, name: 'Ninoy Aquino Day', kind: 'special' },
    { day: lastMondayOfAugust, name: 'National Heroes Day', kind: 'regular' },
    { day: `${y}-11-01`, name: 'All Saints\' Day', kind: 'special' },
    { day: `${y}-11-30`, name: 'Bonifacio Day', kind: 'regular' },
    { day: `${y}-12-08`, name: 'Feast of the Immaculate Conception', kind: 'special' },
    { day: `${y}-12-25`, name: 'Christmas Day', kind: 'regular' },
    { day: `${y}-12-30`, name: 'Rizal Day', kind: 'regular' },
    { day: `${y}-12-31`, name: 'Last Day of the Year', kind: 'special' },
  ].sort((a, b) => a.day.localeCompare(b.day)) as { day: string; name: string; kind: 'regular' | 'special' }[];
}

interface HolidayRow { id: string; day: string; name: string; kind: 'regular' | 'special'; area_ids: string[] }

export function HolidaySettings() {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const areas = useAreas();
  const thisYear = Number(todayManila().slice(0, 4));
  const [year, setYear] = useState(thisYear);
  const [local, setLocal] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const q = useQuery({
    queryKey: ['holidays', year],
    queryFn: async () => {
      const { data, error } = await supabase.from('holidays').select('id,day,name,kind,area_ids').gte('day', `${year}-01-01`).lte('day', `${year}-12-31`).order('day').order('name');
      if (error) throw error;
      return data as HolidayRow[];
    },
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ['holidays'] });
  const areaName = (id: string) => ((areas.data ?? []) as Area[]).find((a) => a.id === id)?.name ?? 'An area';
  const add = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const f = Object.fromEntries(new FormData(form)) as Record<string, string>;
    if (!f.day || !f.name.trim()) return toast('Enter the date and the holiday\'s name.', 'error');
    if (local && !picked.length) return toast('Pick the areas the local holiday is for.', 'error');
    const { error } = await supabase.from('holidays').insert({ day: f.day, name: f.name.trim(), kind: f.kind, area_ids: local ? picked : [] });
    if (error) return toast(error.code === '23505' ? 'That holiday is already on that day.' : errorText(error), 'error');
    form.reset();
    setLocal(false);
    setPicked([]);
    refresh();
    toast('Holiday added.');
  };
  const fill = async () => {
    const rows = holidaysByLaw(year).map((h) => ({ ...h, area_ids: [] }));
    const { data, error } = await supabase.from('holidays').upsert(rows, { onConflict: 'day,name', ignoreDuplicates: true }).select('id');
    if (error) return toast(errorText(error), 'error');
    refresh();
    toast(`${data?.length ?? 0} added. Check the year's proclamation for Eid'l Fitr, Eid'l Adha and any day it moves or adds.`);
  };
  const remove = async (h: HolidayRow) => {
    if (!confirm(`Remove ${h.name} on ${fmtDate(h.day)}? Cutoffs worked out again will pay that day as an ordinary day.`)) return;
    const { error } = await supabase.from('holidays').delete().eq('id', h.id);
    if (error) return toast(errorText(error), 'error');
    refresh();
  };
  return (
    <div className="grid grid-2">
      <div className="panel">
        <div className="panel-head">
          <h2>Holidays in {year}</h2>
          <span className="row">
            <SelectField label="Year" value={String(year)} onChange={(e) => setYear(Number(e.target.value))} options={[thisYear - 1, thisYear, thisYear + 1].map((y) => ({ value: String(y), label: String(y) }))} />
          </span>
        </div>
        <p className="muted small" style={{ padding: '0 16px 12px' }}>A duty on a regular holiday or a special day earns the rates of the post's area (Wages and premiums tab). A local holiday, such as a province's founding day, counts only at the posts of the areas picked for it. Work out pay looks each duty up here.</p>
        {q.isLoading ? <Loading /> : q.error ? <ErrorState error={errorText(q.error)} retry={() => q.refetch()} /> : !q.data?.length ? (
          <Empty title={`No holidays in ${year} yet`}>{can.payroll ? 'Add the holidays set by law, then the ones the year\'s proclamation adds.' : 'Payroll adds them.'}</Empty>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Date</th><th>Holiday</th><th>Kind</th><th>Where</th>{can.payroll && <th />}</tr></thead>
              <tbody>{q.data.map((h) => (
                <tr key={h.id}>
                  <td className="tabular">{fmtDate(h.day)}<span className="cell-sub">{WEEKDAYS[weekday(h.day)]}</span></td>
                  <td><b>{h.name}</b></td>
                  <td>{h.kind === 'regular' ? <Badge tone="info">Regular holiday</Badge> : <Badge>Special day</Badge>}</td>
                  <td>{h.area_ids.length ? h.area_ids.map(areaName).join(', ') : 'All areas'}</td>
                  {can.payroll && <td><button className="link-btn" type="button" onClick={() => remove(h)}>Remove</button></td>}
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
        {can.payroll && <div style={{ padding: '12px 16px' }}><button className="btn btn-line btn-sm" type="button" onClick={fill}>Add the holidays set by law for {year}</button></div>}
      </div>
      {can.payroll && (
        <form className="panel panel-pad form" onSubmit={add}>
          <h2>Add a holiday</h2>
          <div className="form-row">
            <TextField label="Date" name="day" type="date" />
            <SelectField label="Kind" name="kind" defaultValue="regular" options={[{ value: 'regular', label: 'Regular holiday' }, { value: 'special', label: 'Special (non-working) day' }]} />
          </div>
          <TextField label="Name" name="name" placeholder="Eid'l Fitr" />
          <label className="check"><input type="checkbox" checked={local} onChange={(e) => setLocal(e.target.checked)} /> A local holiday, for some areas only</label>
          {local && (
            <div className="stack" style={{ gap: 4 }}>
              {((areas.data ?? []) as Area[]).filter((a) => a.is_active).map((a) => (
                <label key={a.id} className="check"><input type="checkbox" checked={picked.includes(a.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, a.id] : picked.filter((x) => x !== a.id))} />{a.name}</label>
              ))}
            </div>
          )}
          <div className="form-foot"><button className="btn" type="submit">Add the holiday</button></div>
        </form>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- the Employee types tab */
interface TypeRow { code: string; name: string; is_security: boolean; is_field: boolean; pay_basis: 'post_rate' | 'minimum_wage'; sort_order: number; is_active: boolean }
interface AllowanceRow { id: string; employee_type: string; code: string; label: string; amount: number; per: 'duty' | 'cutoff'; note: string | null }

export function useEmployeeTypes() {
  return useQuery({
    queryKey: ['employee-types'],
    queryFn: async () => {
      const [types, allowances] = await Promise.all([
        supabase.from('employee_types').select('code,name,is_security,is_field,pay_basis,sort_order,is_active').order('sort_order').order('name'),
        supabase.from('type_allowances').select('id,employee_type,code,label,amount,per,note').order('label'),
      ]);
      if (types.error) throw types.error;
      if (allowances.error) throw allowances.error;
      return (types.data as TypeRow[]).map((t) => ({ ...t, allowances: (allowances.data as AllowanceRow[]).filter((a) => a.employee_type === t.code) }));
    },
    staleTime: 60_000,
  });
}

const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^([0-9])/, 'x$1').slice(0, 32) || 'type';

export function EmployeeTypeSettings() {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const q = useEmployeeTypes();
  const editTypes = can.hr || can.payroll;
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['employee-types'] });
    qc.invalidateQueries({ queryKey: ['pay-inputs'] });
  };
  const update = async (code: string, patch: Partial<TypeRow>) => {
    const { error } = await supabase.from('employee_types').update(patch).eq('code', code);
    if (error) return toast(errorText(error), 'error');
    refresh();
  };
  const updateAllowance = async (id: string, patch: Partial<AllowanceRow>) => {
    const { error } = await supabase.from('type_allowances').update(patch).eq('id', id);
    if (error) return toast(errorText(error), 'error');
    refresh();
    toast('Saved.');
  };
  const addAllowance = async (type: TypeRow & { allowances: AllowanceRow[] }) => {
    const label = prompt(`Name of the allowance for ${type.name}, as the payslip shows it`)?.trim();
    if (!label) return;
    let code = slug(label);
    while (type.allowances.some((a) => a.code === code)) code = `${code.slice(0, 29)}_${Math.floor(Math.random() * 90 + 10)}`;
    const { error } = await supabase.from('type_allowances').insert({ employee_type: type.code, code, label, amount: 0, per: 'duty' });
    if (error) return toast(errorText(error), 'error');
    refresh();
  };
  const removeAllowance = async (a: AllowanceRow) => {
    if (!confirm(`Remove ${a.label}? Cutoffs worked out again will not pay it.`)) return;
    const { error } = await supabase.from('type_allowances').delete().eq('id', a.id);
    if (error) return toast(errorText(error), 'error');
    refresh();
  };
  const addType = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const f = Object.fromEntries(new FormData(form)) as Record<string, string>;
    if (!f.name.trim()) return toast('Enter the type\'s name.', 'error');
    const { error } = await supabase.from('employee_types').insert({
      code: slug(f.name), name: f.name.trim(), is_security: f.is_security === 'on', is_field: f.is_field === 'on', pay_basis: f.pay_basis, sort_order: 100,
    });
    if (error) return toast(error.code === '23505' ? 'A type with this name exists.' : errorText(error), 'error');
    form.reset();
    refresh();
    toast('Type added.');
  };
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorState error={errorText(q.error)} retry={() => q.refetch()} />;
  return (
    <div className="stack" style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}>
      <div className="panel">
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Type</th><th>Security personnel</th><th>Field by default</th><th>Basic rate</th><th style={{ minWidth: 270 }}>Allowances, the same in every area</th><th>In use</th></tr></thead>
            <tbody>{(q.data ?? []).map((t) => (
              <tr key={t.code}>
                <td><b>{t.name}</b></td>
                <td><input type="checkbox" aria-label={`${t.name}: security personnel`} disabled={!editTypes} checked={t.is_security} onChange={(e) => update(t.code, { is_security: e.target.checked })} /></td>
                <td><input type="checkbox" aria-label={`${t.name}: field personnel by default`} disabled={!editTypes} checked={t.is_field} onChange={(e) => update(t.code, { is_field: e.target.checked })} /></td>
                <td>
                  <select className="select" style={{ minWidth: 236 }} aria-label={`${t.name}: basic rate`} disabled={!editTypes} value={t.pay_basis} onChange={(e) => update(t.code, { pay_basis: e.target.value as TypeRow['pay_basis'] })}>
                    <option value="post_rate">The post's rate</option>
                    <option value="minimum_wage">The region's minimum wage</option>
                  </select>
                </td>
                <td>
                  <div className="stack" style={{ gap: 6 }}>
                    {t.allowances.map((a) => (
                      <div key={a.id} className="stack" style={{ gap: 4 }}>
                      <span className="small"><b>{a.label}</b></span>
                      <div className="row" style={{ flexWrap: 'nowrap', gap: 6 }}>
                        <input className="input" style={{ width: 96 }} type="number" min="0" step="0.01" aria-label={`${a.label} amount (₱)`} disabled={!can.payroll} defaultValue={String(a.amount)}
                          onBlur={(e) => Number(e.target.value) !== Number(a.amount) && Number(e.target.value) >= 0 && updateAllowance(a.id, { amount: Number(e.target.value) })} />
                        <select className="select" style={{ minWidth: 124 }} aria-label={`${a.label} paid`} disabled={!can.payroll} value={a.per} onChange={(e) => updateAllowance(a.id, { per: e.target.value as AllowanceRow['per'] })}>
                          <option value="duty">a duty</option>
                          <option value="cutoff">a cutoff</option>
                        </select>
                        {can.payroll && <button className="link-btn" type="button" aria-label={`Remove ${a.label}`} onClick={() => removeAllowance(a)}>Remove</button>}
                      </div>
                      </div>
                    ))}
                    {!t.allowances.length && <span className="muted small">None</span>}
                    {t.allowances.some((a) => Number(a.amount) === 0) && <span className="muted small">At ₱0 nothing is paid: payroll sets the amount.</span>}
                    {can.payroll && <span><button className="link-btn" type="button" onClick={() => addAllowance(t)}>Add an allowance</button></span>}
                  </div>
                </td>
                <td><input type="checkbox" aria-label={`${t.name}: in use`} disabled={!editTypes} checked={t.is_active} onChange={(e) => update(t.code, { is_active: e.target.checked })} /></td>
              </tr>
            ))}</tbody>
          </table>
        </div>
        <p className="muted small" style={{ padding: '12px 16px' }}>Security personnel count against the guards a post needs and need the security license (LESP) to be deployed; the other documents needed for deployment apply to everyone in the field. A type paid the region's minimum wage gets it at any post, whatever the post's rate. Allowances are paid for each duty, or once in a cutoff with any duty, and are not basic pay for the 13th month. HR sets each employee's type on their page.</p>
      </div>
      {editTypes && (
        <form className="panel panel-pad form" onSubmit={addType} style={{ maxWidth: 560 }}>
          <h2>Add a type</h2>
          <TextField label="Name" name="name" placeholder="Driver" />
          <SelectField label="Basic rate" name="pay_basis" defaultValue="post_rate" options={[{ value: 'post_rate', label: 'The post\'s rate' }, { value: 'minimum_wage', label: 'The region\'s minimum wage' }]} />
          <label className="check"><input type="checkbox" name="is_security" /> Security personnel</label>
          <label className="check"><input type="checkbox" name="is_field" defaultChecked /> Field personnel by default</label>
          <div className="form-foot"><button className="btn" type="submit">Add the type</button></div>
        </form>
      )}
    </div>
  );
}
