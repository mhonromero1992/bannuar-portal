/**
 * The pay engine: client pay rules (formulas), night differential, holiday and rest-day premiums, pay
 * for a cutoff and the 13th month. Plain arithmetic on what the portal reads from the database; it
 * writes nothing. It has no imports so `npm run test:pay` can test it directly in Node.
 *
 * A pay rule belongs to a client and is shared by its posts; each post has its own hourly rate, else
 * its client's, else its region's minimum wage. A guard's assignment history says which post, duty,
 * shift and rest day applied on which days. The pay settings (PayContext) add the regions' minimum
 * wages, each area's table of premium rates, the holiday calendar, each employee type's allowances,
 * and the month from which every cutoff pays its own share of the 13th month.
 */

// ---------------------------------------------------------------------------------- types
export type NightRule = 'last_shift' | 'night_hours' | 'none';
export interface FormulaLine { code: string; label: string; formula: string; kind?: 'earning' | 'deduction'; thirteenth?: boolean }
export interface PayRule {
  id: string; client_id: string | null; name: string; is_default: boolean; is_active?: boolean;
  regular_hours: number; night_diff: NightRule; night_diff_hours: number; days_per_month: number; formulas: FormulaLine[];
  notes?: string | null;
}
export interface PayRate { site_id: string | null; client_id: string | null; effective_from: string; hourly_rate: number }
export interface Post { id: string; name: string; code?: string | null; client_id: string | null; pay_rule_id?: string | null; area_id?: string | null; wage_region_id?: string | null }
export interface Assignment { employee_id: string; site_id: string; start_date: string; end_date: string | null; duty_hours: number; shift_start: string; rest_day?: number | null }
export interface Person { id: string; employee_no: string; name: string; date_hired?: string | null; date_separated?: string | null; employee_type?: string | null }

/** A region's daily minimum wage from a wage order (regional_wages). */
export interface RegionalWage { wage_region_id: string; effective_from: string; daily_wage: number }
export interface Area { id: string; name?: string; wage_region_id?: string | null }
/** Overtime, rest-day and holiday pay in percent of the hourly rate: the first 8 hours, and overtime (premium_rates). */
export interface PremiumRates {
  id?: string; name?: string; is_default?: boolean; area_ids?: string[];
  overtime: number; rest_day: number; rest_day_ot: number; special_day: number; special_day_ot: number;
  special_rest_day: number; special_rest_day_ot: number; holiday: number; holiday_ot: number; holiday_rest_day: number; holiday_rest_day_ot: number;
}
export interface Holiday { day: string; name: string; kind: 'regular' | 'special'; area_ids?: string[] | null }
/** What an employee type earns on top: pesos a duty, or once a cutoff with any duty (type_allowances). */
export interface Allowance { code: string; label: string; amount: number; per: 'duty' | 'cutoff' }
export type PayBasis = 'post_rate' | 'minimum_wage';
export interface EmployeeType { code: string; name: string; pay_basis: PayBasis; allowances?: Allowance[] }
/** Night differential for every area, and the month from which each cutoff pays its own share of the 13th month (null: none). */
export interface PaySettings { night_diff_pct: number; thirteenth_cutoff_month: number | null }
export interface PayContext { areas: Area[]; wages: RegionalWage[]; premiums: PremiumRates[]; holidays: Holiday[]; settings: PaySettings; types: EmployeeType[] }

/** The Labor Code's rates (Arts. 87, 93, 94 and DOLE's handbook): the standard table's defaults. */
export const LABOR_CODE: PremiumRates = {
  overtime: 125, rest_day: 130, rest_day_ot: 169, special_day: 130, special_day_ot: 169, special_rest_day: 150, special_rest_day_ot: 195,
  holiday: 200, holiday_ot: 260, holiday_rest_day: 260, holiday_rest_day_ot: 338,
};
/** The days a duty can fall on, beyond an ordinary day, as rows of a table of rates. */
export const PREMIUM_DAYS: { kind: Exclude<DayKind, 'ordinary'>; label: string; first: keyof PremiumRates; ot: keyof PremiumRates }[] = [
  { kind: 'rest', label: 'Rest day', first: 'rest_day', ot: 'rest_day_ot' },
  { kind: 'special', label: 'Special day', first: 'special_day', ot: 'special_day_ot' },
  { kind: 'special_rest', label: 'Special day on a rest day', first: 'special_rest_day', ot: 'special_rest_day_ot' },
  { kind: 'holiday', label: 'Regular holiday', first: 'holiday', ot: 'holiday_ot' },
  { kind: 'holiday_rest', label: 'Regular holiday on a rest day', first: 'holiday_rest_day', ot: 'holiday_rest_day_ot' },
];
export const DEFAULT_SETTINGS: PaySettings = { night_diff_pct: 10, thirteenth_cutoff_month: null };
export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// ---------------------------------------------------------------------------------- formulas
export class FormulaError extends Error {
  pos: number;
  constructor(message: string, pos = -1) {
    super(message);
    this.pos = pos;
  }
}

/** What a formula can use. Each line's code also becomes a name for the lines after it. */
export const VARIABLES: { name: string; meaning: string }[] = [
  { name: 'rate', meaning: 'hourly rate at the post' },
  { name: 'daily_rate', meaning: 'hourly rate × regular hours a day' },
  { name: 'days', meaning: 'duty days' },
  { name: 'duty_length', meaning: 'hours in one duty: 8, 12 or 24' },
  { name: 'duty_hours', meaning: 'all hours on duty' },
  { name: 'regular_hours', meaning: 'regular hours, up to the rule’s regular hours a duty' },
  { name: 'overtime_hours', meaning: 'hours past the regular hours' },
  { name: 'night_hours', meaning: 'night differential hours under the rule' },
  { name: 'ot_rate', meaning: 'overtime rate in the post’s area, such as 125%' },
  { name: 'nd_rate', meaning: 'night differential rate for every area, such as 10%' },
  { name: 'holiday_days', meaning: 'duties on a regular holiday' },
  { name: 'special_days', meaning: 'duties on a special day' },
  { name: 'rest_days', meaning: 'duties on the guard’s rest day' },
  { name: 'holiday_premium', meaning: 'what holiday and special-day duties earn on top of basic and overtime pay, at the area’s rates' },
  { name: 'restday_premium', meaning: 'what rest-day duties earn on top of basic and overtime pay, at the area’s rates' },
];
const FUNCTIONS: Record<string, [number, number]> = { min: [1, 20], max: [1, 20], round: [1, 2], floor: [1, 1], ceil: [1, 1], abs: [1, 1], if: [3, 3] };
const COMPARE = ['<', '<=', '>', '>=', '==', '!='];

type Tok = { k: 'num' | 'id' | 'op' | 'end'; v: string; n: number; pos: number };
export type Node =
  | { t: 'num'; v: number }
  | { t: 'var'; name: string; pos: number }
  | { t: 'neg'; a: Node }
  | { t: 'bin'; op: string; a: Node; b: Node; pos: number }
  | { t: 'call'; fn: string; args: Node[]; pos: number };

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const rest = src.slice(i);
    if (/^\s/.test(rest)) { i++; continue; }
    const num = /^(\d+(?:\.\d+)?|\.\d+)(%?)/.exec(rest);
    if (num) {
      out.push({ k: 'num', v: num[0], n: Number(num[1]) / (num[2] ? 100 : 1), pos: i });
      i += num[0].length;
      continue;
    }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
    if (id) { out.push({ k: 'id', v: id[0].toLowerCase(), n: 0, pos: i }); i += id[0].length; continue; }
    const op = /^(<=|>=|==|!=|[-+*/^(),<>])/.exec(rest);
    if (op) { out.push({ k: 'op', v: op[0], n: 0, pos: i }); i += op[0].length; continue; }
    throw new FormulaError(`"${src[i]}" cannot be used in a formula (character ${i + 1})`, i);
  }
  out.push({ k: 'end', v: '', n: 0, pos: src.length });
  return out;
}

/** Read a formula. Only the names given are allowed, so a typo is caught when the rule is saved. */
export function parseFormula(src: string, names: Set<string>): Node {
  if (!src.trim()) throw new FormulaError('Write a formula, for example rate * regular_hours');
  if (src.length > 300) throw new FormulaError('Keep a formula under 300 characters');
  const toks = tokenize(src);
  let i = 0;
  const peek = () => toks[i];
  const isOp = (t: Tok, v: string) => t.k === 'op' && t.v === v;
  const fail = (t: Tok): never => {
    throw new FormulaError(t.k === 'end' ? 'The formula ends too early' : `Unexpected "${t.v}" at character ${t.pos + 1}`, t.pos);
  };
  const expect = (v: string) => {
    const t = toks[i++];
    if (!isOp(t, v)) throw new FormulaError(t.k === 'end' ? `Missing "${v}" at the end` : `Expected "${v}" at character ${t.pos + 1}`, t.pos);
  };
  const cmp = (): Node => {
    const a = add();
    const t = peek();
    if (t.k === 'op' && COMPARE.includes(t.v)) { i++; return { t: 'bin', op: t.v, a, b: add(), pos: t.pos }; }
    return a;
  };
  const add = (): Node => {
    let a = mul();
    for (let t = peek(); isOp(t, '+') || isOp(t, '-'); t = peek()) { i++; a = { t: 'bin', op: t.v, a, b: mul(), pos: t.pos }; }
    return a;
  };
  const mul = (): Node => {
    let a = unary();
    for (let t = peek(); isOp(t, '*') || isOp(t, '/'); t = peek()) { i++; a = { t: 'bin', op: t.v, a, b: unary(), pos: t.pos }; }
    return a;
  };
  const unary = (): Node => {
    const t = peek();
    if (isOp(t, '-') || isOp(t, '+')) { i++; const a = unary(); return t.v === '-' ? { t: 'neg', a } : a; }
    return power();
  };
  const power = (): Node => {
    const a = primary();
    const t = peek();
    if (isOp(t, '^')) { i++; return { t: 'bin', op: '^', a, b: unary(), pos: t.pos }; }
    return a;
  };
  const primary = (): Node => {
    const t = toks[i++];
    if (t.k === 'num') return { t: 'num', v: t.n };
    if (t.k === 'id') {
      if (isOp(peek(), '(')) {
        const arity = FUNCTIONS[t.v];
        if (!arity) throw new FormulaError(`There is no function "${t.v}". Use min, max, round, floor, ceil, abs or if.`, t.pos);
        i++;
        const args: Node[] = [];
        if (!isOp(peek(), ')')) {
          args.push(cmp());
          while (isOp(peek(), ',')) { i++; args.push(cmp()); }
        }
        expect(')');
        if (args.length < arity[0] || args.length > arity[1]) {
          throw new FormulaError(`${t.v}() takes ${arity[0] === arity[1] ? arity[0] : `${arity[0]} to ${arity[1]}`} value${arity[1] === 1 ? '' : 's'}`, t.pos);
        }
        return { t: 'call', fn: t.v, args, pos: t.pos };
      }
      if (!names.has(t.v)) throw new FormulaError(`Unknown name "${t.v}" at character ${t.pos + 1}`, t.pos);
      return { t: 'var', name: t.v, pos: t.pos };
    }
    if (isOp(t, '(')) { const e = cmp(); expect(')'); return e; }
    return fail(t);
  };
  const node = cmp();
  if (peek().k !== 'end') fail(peek());
  return node;
}

/** Round half away from zero: money to the centavo, or to any number of digits. */
export function roundTo(x: number, digits = 2): number {
  const f = 10 ** digits;
  return (Math.sign(x) * Math.round(Math.abs(x) * f + 1e-7)) / f;
}
export const money = (x: number) => roundTo(x, 2);

export function evaluate(node: Node, vars: Record<string, number>): number {
  switch (node.t) {
    case 'num': return node.v;
    case 'var': {
      const v = vars[node.name];
      if (v === undefined || !Number.isFinite(v)) throw new FormulaError(`"${node.name}" has no value here`, node.pos);
      return v;
    }
    case 'neg': return -evaluate(node.a, vars);
    case 'bin': {
      const a = evaluate(node.a, vars);
      const b = evaluate(node.b, vars);
      switch (node.op) {
        case '+': return a + b;
        case '-': return a - b;
        case '*': return a * b;
        case '/':
          if (b === 0) throw new FormulaError('Division by zero', node.pos);
          return a / b;
        case '^': return a ** b;
        case '<': return a < b ? 1 : 0;
        case '<=': return a <= b ? 1 : 0;
        case '>': return a > b ? 1 : 0;
        case '>=': return a >= b ? 1 : 0;
        case '==': return Math.abs(a - b) < 1e-9 ? 1 : 0;
        default: return Math.abs(a - b) >= 1e-9 ? 1 : 0;
      }
    }
    case 'call': {
      if (node.fn === 'if') return evaluate(node.args[0], vars) !== 0 ? evaluate(node.args[1], vars) : evaluate(node.args[2], vars);
      const xs = node.args.map((a) => evaluate(a, vars));
      switch (node.fn) {
        case 'min': return Math.min(...xs);
        case 'max': return Math.max(...xs);
        case 'round': return roundTo(xs[0], xs[1] ?? 0);
        case 'floor': return Math.floor(xs[0] + 1e-9);
        case 'ceil': return Math.ceil(xs[0] - 1e-9);
        default: return Math.abs(xs[0]);
      }
    }
  }
}

export interface CompiledLine extends FormulaLine { node: Node }
export interface Compiled { lines: CompiledLine[]; errors: Record<number, string> }
const RESERVED = new Set([...VARIABLES.map((v) => v.name), ...Object.keys(FUNCTIONS)]);

/** Check every line of a rule: codes, names and formulas. Lines may use the codes of lines above. */
export function compileLines(lines: FormulaLine[]): Compiled {
  const names = new Set(VARIABLES.map((v) => v.name));
  const out: CompiledLine[] = [];
  const errors: Record<number, string> = {};
  lines.forEach((l, idx) => {
    const code = (l.code ?? '').trim();
    try {
      if (!/^[a-z][a-z0-9_]{0,31}$/.test(code)) throw new FormulaError('Use a code of small letters, digits and _ (for example night_diff)');
      if (RESERVED.has(code)) throw new FormulaError(`"${code}" is already a name formulas use; pick another code`);
      if (out.some((x) => x.code === code)) throw new FormulaError(`Another line already uses the code "${code}"`);
      if (!(l.label ?? '').trim()) throw new FormulaError('Give the line a name');
      out.push({ ...l, code, node: parseFormula(l.formula ?? '', names) });
      names.add(code);
    } catch (e) {
      errors[idx] = e instanceof Error ? e.message : String(e);
    }
  });
  return { lines: out, errors };
}

export interface LineAmount { code: string; label: string; kind: 'earning' | 'deduction'; thirteenth: boolean; amount: number }

/** Work out each line, to the centavo, in order. */
export function runLines(lines: CompiledLine[], vars: Record<string, number>): LineAmount[] {
  const scope = { ...vars };
  return lines.map((l) => {
    const raw = evaluate(l.node, scope);
    if (!Number.isFinite(raw)) throw new FormulaError(`${l.label} does not give a number`);
    const amount = money(raw);
    scope[l.code] = amount;
    return { code: l.code, label: l.label.trim(), kind: l.kind === 'deduction' ? 'deduction' : 'earning', thirteenth: Boolean(l.thirteenth), amount };
  });
}

// ---------------------------------------------------------------------------------- night differential
const toMinutes = (t: string) => {
  const [h, m] = t.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
};

/** Hours of one duty between 10pm and 6am. */
export function nightOverlap(shiftStart: string, dutyHours: number): number {
  const s = toMinutes(shiftStart);
  const e = s + dutyHours * 60;
  let total = 0;
  for (const day of [-1440, 0, 1440]) total += Math.max(0, Math.min(e, day + 30 * 60) - Math.max(s, day + 22 * 60));
  return total / 60;
}

/**
 * Night differential hours one duty earns.
 * - last_shift: the last guard of the day earns the rule's hours (8): every 24-hour duty, and the
 *   shift that covers most of 10pm to 6am, which is the 12-hour shift from 6pm or the 8-hour shift
 *   from 10pm. Day shifts earn none.
 * - night_hours: every hour actually worked between 10pm and 6am, as the Labor Code counts it.
 */
export function nightHoursPerDuty(rule: Pick<PayRule, 'night_diff' | 'night_diff_hours'>, shiftStart: string, dutyHours: number): number {
  if (rule.night_diff === 'none') return 0;
  const overlap = nightOverlap(shiftStart, dutyHours);
  if (rule.night_diff === 'night_hours') return overlap;
  return dutyHours >= 24 || overlap > 4 ? Number(rule.night_diff_hours) : 0;
}

/** "18:00" as "6:00 PM". */
export function timeLabel(t: string): string {
  const [h, m] = t.split(':').map(Number);
  return `${h % 12 || 12}:${String(m || 0).padStart(2, '0')} ${h % 24 < 12 ? 'AM' : 'PM'}`;
}
const addHours = (t: string, n: number) => {
  const mins = (((toMinutes(t) + n * 60) % 1440) + 1440) % 1440;
  return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
};

/** The shifts of a duty pattern: one 24-hour duty, two 12-hour shifts or three 8-hour shifts. */
export function shiftSlots(dutyHours: number, firstStart: string): { start: string; label: string; night: boolean }[] {
  const count = Math.max(1, Math.round(24 / dutyHours));
  return Array.from({ length: count }, (_, i) => {
    const start = addHours(firstStart.slice(0, 5), i * dutyHours);
    const night = nightHoursPerDuty({ night_diff: 'last_shift', night_diff_hours: 8 }, start, dutyHours) > 0;
    return { start, night, label: dutyHours >= 24 ? `24 hours from ${timeLabel(start)}` : `${timeLabel(start)} to ${timeLabel(addHours(start, dutyHours))}` };
  });
}

/** Duties of a stretch that fell on each kind of day beyond an ordinary one. */
export type DayCounts = Partial<Record<Exclude<DayKind, 'ordinary'>, number>>;
export interface DutyExtras { counts?: DayCounts; premiums?: PremiumRates; ndPct?: number }

/**
 * What the duties on holidays and rest days earn on top of basic pay (every duty's regular hours at
 * 100%) and overtime (its overtime hours at the area's overtime rate), at the area's table: a regular
 * holiday's 8 hours at 200% earn 100% more, its overtime at 260% earns 135% more than 125%. Special
 * days count with holidays, and a holiday on a rest day is a holiday at its own rate.
 */
export function premiums(rate: number, regularHours: number, dutyLength: number, counts: DayCounts = {}, table: PremiumRates = LABOR_CODE): { holiday: number; rest: number } {
  const reg = Math.min(dutyLength, regularHours);
  const ot = Math.max(dutyLength - regularHours, 0);
  const extra = (first: number, overtime: number) => rate * (((Number(first) - 100) / 100) * reg + ((Number(overtime) - Number(table.overtime)) / 100) * ot);
  const n = (k: keyof DayCounts) => Number(counts[k] ?? 0);
  return {
    holiday: n('special') * extra(table.special_day, table.special_day_ot) + n('special_rest') * extra(table.special_rest_day, table.special_rest_day_ot)
      + n('holiday') * extra(table.holiday, table.holiday_ot) + n('holiday_rest') * extra(table.holiday_rest_day, table.holiday_rest_day_ot),
    rest: n('rest') * extra(table.rest_day, table.rest_day_ot),
  };
}

/** The figures a formula sees for a stretch of duty at one post and one rate. */
export function dutyVariables(rule: PayRule, rate: number, days: number, dutyLength: number, shiftStart: string, extra: DutyExtras = {}): Record<string, number> {
  const regular = Number(rule.regular_hours);
  const table = extra.premiums ?? LABOR_CODE;
  const c = extra.counts ?? {};
  const n = (k: keyof DayCounts) => Number(c[k] ?? 0);
  const p = premiums(rate, regular, dutyLength, c, table);
  return {
    rate,
    daily_rate: rate * regular,
    days,
    duty_length: dutyLength,
    duty_hours: days * dutyLength,
    regular_hours: days * Math.min(dutyLength, regular),
    overtime_hours: days * Math.max(dutyLength - regular, 0),
    night_hours: days * nightHoursPerDuty(rule, shiftStart, dutyLength),
    ot_rate: Number(table.overtime) / 100,
    nd_rate: Number(extra.ndPct ?? DEFAULT_SETTINGS.night_diff_pct) / 100,
    holiday_days: n('holiday') + n('holiday_rest'),
    special_days: n('special') + n('special_rest'),
    rest_days: n('rest') + n('special_rest') + n('holiday_rest'),
    holiday_premium: p.holiday,
    restday_premium: p.rest,
  };
}

// ---------------------------------------------------------------------------------- dates (YYYY-MM-DD, calendar days)
const toTime = (d: string) => {
  const [y, m, dd] = d.slice(0, 10).split('-').map(Number);
  return Date.UTC(y, m - 1, dd);
};
const fromTime = (t: number) => new Date(t).toISOString().slice(0, 10);
export const addDays = (d: string, n: number) => fromTime(toTime(d) + n * 86400000);
/** Days from a to b, counting both. */
export const dayCount = (a: string, b: string) => Math.round((toTime(b) - toTime(a)) / 86400000) + 1;
const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const maxDate = (...ds: (string | null | undefined)[]) => ds.filter(Boolean).sort().at(-1) as string;
const minDate = (...ds: (string | null | undefined)[]) => ds.filter(Boolean).sort()[0] as string;

/** Each calendar month in a range, with the days of it the range covers. */
function monthParts(from: string, to: string): { covered: number; inMonth: number }[] {
  const out: { covered: number; inMonth: number }[] = [];
  let [y, m] = from.split('-').map(Number);
  for (;;) {
    const dim = daysInMonth(y, m);
    const first = `${y}-${String(m).padStart(2, '0')}-01`;
    const last = `${y}-${String(m).padStart(2, '0')}-${String(dim).padStart(2, '0')}`;
    const a = maxDate(from, first);
    const b = minDate(to, last);
    if (a <= b) out.push({ covered: dayCount(a, b), inMonth: dim });
    if (last >= to) return out;
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
}

/** Months a range covers: a whole month counts 1, part of a month its share of that month's days. */
export const monthsCovered = (from: string, to: string) => monthParts(from, to).reduce((t, p) => t + p.covered / p.inMonth, 0);

/** Duty days a rule expects in a range: days_per_month for each month, shared by its days. */
export const scheduledDays = (from: string, to: string, perMonth: number) => monthParts(from, to).reduce((t, p) => t + (p.covered * perMonth) / p.inMonth, 0);

/** The day of the week: 0 Sunday to 6 Saturday. */
export const weekday = (d: string) => new Date(toTime(d)).getUTCDay();

// ---------------------------------------------------------------------------------- holidays and rest days
export type DayKind = 'ordinary' | 'rest' | 'special' | 'special_rest' | 'holiday' | 'holiday_rest';

/** The calendar by day, to look up many days at once. */
export function holidayBook(holidays: Holiday[]): Map<string, Holiday[]> {
  const out = new Map<string, Holiday[]>();
  for (const h of holidays) out.set(h.day.slice(0, 10), [...(out.get(h.day.slice(0, 10)) ?? []), h]);
  return out;
}

/** The holidays that apply to a post's area on a day: national ones, and local ones naming the area. */
export function holidaysOn(day: string, areaId: string | null | undefined, book: Map<string, Holiday[]>): Holiday[] {
  return (book.get(day) ?? []).filter((h) => !h.area_ids?.length || (areaId ? h.area_ids.includes(areaId) : false));
}

/**
 * The kind of day a duty fell on: a regular holiday comes before a special day, and either on the
 * guard's rest day (the assignment's weekday) is its own kind, with its own rate.
 */
export function dayKind(day: string, areaId: string | null | undefined, restDay: number | null | undefined, book: Map<string, Holiday[]>): DayKind {
  const hs = holidaysOn(day, areaId, book);
  const rest = restDay !== null && restDay !== undefined && weekday(day) === Number(restDay);
  if (hs.some((h) => h.kind === 'regular')) return rest ? 'holiday_rest' : 'holiday';
  if (hs.length) return rest ? 'special_rest' : 'special';
  return rest ? 'rest' : 'ordinary';
}

// ---------------------------------------------------------------------------------- rules and rates
/** A post's rule: its own, else its client's default, else the agency default. */
export function ruleFor(post: Post | undefined, rules: PayRule[]): PayRule | null {
  if (!post) return null;
  return (
    (post.pay_rule_id ? rules.find((r) => r.id === post.pay_rule_id) : undefined) ??
    rules.find((r) => r.is_default && r.client_id !== null && r.client_id === post.client_id) ??
    rules.find((r) => r.is_default && r.client_id === null) ??
    null
  );
}

export interface RatePiece { from: string; to: string; rate: number | null }
export type RateSource = 'post' | 'client' | 'minimum_wage';
/** The regions' minimum wages, and the region of a post (its own, else its area's). */
export interface Regional { wages: RegionalWage[]; regionOf: (post: Post) => string | null }

/**
 * Rates by post, client and region: the hourly rate in force on a day, and a range cut where it
 * changes. A post's own rate comes first, then its client's, then its region's minimum wage (the
 * daily wage ÷ 8). An employee type paid the minimum wage gets the region's whatever the post's rate.
 */
export function rateBook(rates: PayRate[], regional?: Regional) {
  const bySite = new Map<string, PayRate[]>();
  const byClient = new Map<string, PayRate[]>();
  for (const r of rates) {
    const key = r.site_id ?? r.client_id;
    if (!key) continue;
    const map = r.site_id ? bySite : byClient;
    map.set(key, [...(map.get(key) ?? []), r]);
  }
  const byRegion = new Map<string, RegionalWage[]>();
  for (const w of regional?.wages ?? []) byRegion.set(w.wage_region_id, [...(byRegion.get(w.wage_region_id) ?? []), w]);
  const latest = <T extends { effective_from: string }>(list: T[] | undefined, day: string) => {
    let best: T | undefined;
    for (const r of list ?? []) if (r.effective_from <= day && (!best || r.effective_from > best.effective_from)) best = r;
    return best;
  };
  const regionOf = (post: Post) => regional?.regionOf(post) ?? null;
  /** The region's daily minimum wage on a day, or null. */
  const minimumWage = (post: Post, day: string): number | null => {
    const region = regionOf(post);
    const w = region ? latest(byRegion.get(region), day) : undefined;
    return w ? Number(w.daily_wage) : null;
  };
  const pick = (post: Post, day: string, basis: PayBasis): { rate: number | null; source: RateSource | null } => {
    if (basis !== 'minimum_wage') {
      const own = latest(bySite.get(post.id), day);
      if (own) return { rate: Number(own.hourly_rate), source: 'post' };
      const client = post.client_id ? latest(byClient.get(post.client_id), day) : undefined;
      if (client) return { rate: Number(client.hourly_rate), source: 'client' };
    }
    const daily = minimumWage(post, day);
    return daily === null ? { rate: null, source: null } : { rate: daily / 8, source: 'minimum_wage' };
  };
  const on = (post: Post, day: string, basis: PayBasis = 'post_rate'): number | null => pick(post, day, basis).rate;
  const source = (post: Post, day: string, basis: PayBasis = 'post_rate') => pick(post, day, basis).source;
  const split = (post: Post, from: string, to: string, basis: PayBasis = 'post_rate'): RatePiece[] => {
    const cuts = new Set([from]);
    const region = regionOf(post);
    const changes = [
      ...(basis === 'minimum_wage' ? [] : [...(bySite.get(post.id) ?? []), ...(post.client_id ? byClient.get(post.client_id) ?? [] : [])]),
      ...(region ? byRegion.get(region) ?? [] : []),
    ];
    for (const r of changes) if (r.effective_from > from && r.effective_from <= to) cuts.add(r.effective_from);
    const starts = [...cuts].sort();
    const out: RatePiece[] = [];
    starts.forEach((s, i) => {
      const piece = { from: s, to: i + 1 < starts.length ? addDays(starts[i + 1], -1) : to, rate: on(post, s, basis) };
      const last = out.at(-1);
      if (last && last.rate === piece.rate) last.to = piece.to;
      else out.push(piece);
    });
    return out;
  };
  return { on, split, source, minimumWage };
}

/** Today in Manila (UTC+8, no daylight saving), as YYYY-MM-DD. */
const manilaToday = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);

/** Of dated entries (rates, wage orders), the one in force on a day: the latest that starts on or before it. */
export function inForce<T extends { effective_from: string }>(list: T[], day: string = manilaToday()): T | undefined {
  let best: T | undefined;
  for (const r of list) if (r.effective_from <= day && (!best || r.effective_from > best.effective_from)) best = r;
  return best;
}

/** Posts whose own or client rate is below their region's minimum wage on a day (daily wage ÷ 8 an hour). */
export function belowMinimum(posts: Post[], rates: PayRate[], ctx: Partial<PayContext>, day: string): { post: Post; rate: number; daily: number; source: 'post' | 'client' }[] {
  const c = payContext(ctx);
  const book = rateBook(rates, c.regional);
  const out: { post: Post; rate: number; daily: number; source: 'post' | 'client' }[] = [];
  for (const post of posts) {
    const source = book.source(post, day);
    const rate = book.on(post, day);
    const daily = book.minimumWage(post, day);
    if ((source === 'post' || source === 'client') && rate !== null && daily !== null && rate < daily / 8 - 1e-9) out.push({ post, rate, daily, source });
  }
  return out;
}

/** True when a rule's lines use the holiday or rest-day premium. */
export const paysPremiums = (rule: Pick<PayRule, 'formulas'>) =>
  (Array.isArray(rule.formulas) ? rule.formulas : []).some((l) => /\b(holiday_premium|restday_premium)\b/i.test(l.formula ?? ''));

/** Cut rate pieces at given days (each starts a new piece), keeping their rates. */
export function cutPieces(pieces: RatePiece[], days: string[]): RatePiece[] {
  const out: RatePiece[] = [];
  for (const p of pieces) {
    const starts = [...new Set([p.from, ...days.filter((d) => d > p.from && d <= p.to)])].sort();
    starts.forEach((s, i) => out.push({ from: s, to: i + 1 < starts.length ? addDays(starts[i + 1], -1) : p.to, rate: p.rate }));
  }
  return out;
}

/**
 * The days a stretch is cut at for the 13th month paid in each cutoff: the setting's month (October:
 * the 1st of October) and the new year, so each piece is wholly in or out of the months paid in cutoffs.
 */
export function thirteenthCuts(from: string, to: string, month: number | null | undefined): string[] {
  if (!month) return [];
  const out: string[] = [];
  for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)) + 1; y++) out.push(`${y}-01-01`, `${y}-${String(month).padStart(2, '0')}-01`);
  return out;
}

/** True when a piece (cut by thirteenthCuts) falls in the months whose cutoffs pay their own 13th month. */
export const paysOwnThirteenth = (from: string, month: number | null | undefined) => Boolean(month) && from >= `${from.slice(0, 4)}-${String(month).padStart(2, '0')}-01`;

/** The pay settings ready to look up: the areas' regions and tables, the calendar, the types. */
export function payContext(ctx: Partial<PayContext> = {}) {
  const areaById = new Map((ctx.areas ?? []).map((a) => [a.id, a]));
  const tables = ctx.premiums ?? [];
  const standard = tables.find((t) => t.is_default) ?? LABOR_CODE;
  const typeByCode = new Map((ctx.types ?? []).map((t) => [t.code, t]));
  const settings: PaySettings = { ...DEFAULT_SETTINGS, ...(ctx.settings ?? {}) };
  const regionOf = (post: Post) => post.wage_region_id ?? (post.area_id ? areaById.get(post.area_id)?.wage_region_id ?? null : null);
  return {
    settings,
    holidays: holidayBook(ctx.holidays ?? []),
    regional: { wages: ctx.wages ?? [], regionOf } as Regional,
    /** The table of rates for a post's area: one that names the area, else the standard. */
    premiumsFor: (areaId: string | null | undefined): PremiumRates => (areaId ? tables.find((t) => !t.is_default && t.area_ids?.includes(areaId)) : undefined) ?? standard,
    typeOf: (person?: Person) => (person?.employee_type ? typeByCode.get(person.employee_type) : undefined),
  };
}

function compiledFor(cache: Map<string, Compiled>, rule: PayRule): Compiled {
  let c = cache.get(rule.id);
  if (!c) {
    c = compileLines(Array.isArray(rule.formulas) ? rule.formulas : []);
    cache.set(rule.id, c);
  }
  return c;
}
const firstError = (c: Compiled) => Object.values(c.errors)[0];

/** Why a post has no rate on a day, in words payroll can act on. */
function noRate(post: Post, day: string, basis: PayBasis): string {
  return basis === 'minimum_wage'
    ? `${post.name} has no minimum wage for its region on ${day}: set the region and its wage in Settings`
    : `${post.name} has no hourly rate on ${day}, and no minimum wage for its region to fall back on`;
}

// ---------------------------------------------------------------------------------- 13th month
/**
 * A stretch of a guard's 13th month: "released" is basic pay that published cutoffs paid at a post;
 * "projected" is the rest of the year no published cutoff covers yet, worked out from the assignment
 * at the post's rate and rule for its duty days (so the payout on 24 December can be complete).
 */
export interface ThirteenthPiece {
  /** "in_cutoff": the 13th month cutoffs paid with their own pay (from October), not part of the payout */
  kind: 'released' | 'projected' | 'in_cutoff';
  site_id: string; post: string; from: string; to: string;
  /** projected: the hourly rate, the duty length, and the months and duty days the schedule gives */
  rate: number | null; duty_hours: number; months: number; days: number;
  /** released and in_cutoff: the published cutoffs that paid it */
  cutoffs: number;
  basic: number; share: number; problem?: string;
}
export interface ThirteenthRow {
  person: Person; pieces: ThirteenthPiece[];
  /** the payout: its basic pay and 13th month, then the 13th month by where it comes from */
  basic: number; amount: number; released: number; projected: number;
  /** the 13th month already paid with each cutoff (from October), apart from the payout */
  in_cutoffs: number;
  problems: string[];
}
/** What published cutoffs paid, by employee and post (thirteenth_month_released() in the database). */
export interface ReleasedBasis {
  cutoffs: { from: string; to: string }[];
  rows: { employee_id: string; site_id: string | null; post: string; from: string; to: string; basic: number; cutoffs: number }[];
  /** the days the payout covers (January to September when cutoffs pay theirs from October) */
  payout?: { from: string; to: string };
  /** the 13th month each employee's cutoffs paid with their own pay */
  paid?: { employee_id: string; amount: number; basic: number; cutoffs: number; from: string; to: string }[];
}

/** The days of a year (up to a day, when given) that no released cutoff covers, as ranges. */
export function uncovered(year: number, cutoffs: { from: string; to: string }[], until?: string): { from: string; to: string }[] {
  const yFrom = `${year}-01-01`;
  const yTo = until && until < `${year}-12-31` ? until : `${year}-12-31`;
  const spans = cutoffs.map((c) => ({ from: maxDate(c.from, yFrom), to: minDate(c.to, yTo) })).filter((c) => c.from <= c.to).sort((a, b) => a.from.localeCompare(b.from));
  const out: { from: string; to: string }[] = [];
  let next = yFrom;
  for (const c of spans) {
    if (c.from > next) out.push({ from: next, to: addDays(c.from, -1) });
    if (c.to >= next) next = addDays(c.to, 1);
  }
  if (next <= yTo) out.push({ from: next, to: yTo });
  return out;
}

/**
 * The 13th month from the schedule (PD 851's twelfth of the basic pay, for each stretch of a guard's
 * year at one post and one rate): basic pay is what the post's rule calls basic (lines marked
 * "13th month") for the rule's duty days a month. Only the days in `windows` count (all the year when
 * left out). Example: ₱100 an hour for January to March at 8 regular hours and 26 days a month is
 * 100 × 8 × 26 × 3 = ₱62,400 basic, so ₱5,200 of 13th month.
 */
export function thirteenthMonth(year: number, people: Person[], assignments: Assignment[], posts: Post[], rules: PayRule[], rates: PayRate[], windows?: { from: string; to: string }[], ctx?: Partial<PayContext>): ThirteenthRow[] {
  const yFrom = `${year}-01-01`;
  const yTo = `${year}-12-31`;
  const spans = windows ?? [{ from: yFrom, to: yTo }];
  const postById = new Map(posts.map((p) => [p.id, p]));
  const c = payContext(ctx);
  const book = rateBook(rates, c.regional);
  const cache = new Map<string, Compiled>();
  const byPerson = new Map<string, Assignment[]>();
  for (const a of assignments) byPerson.set(a.employee_id, [...(byPerson.get(a.employee_id) ?? []), a]);
  const out: ThirteenthRow[] = [];
  for (const person of people) {
    const pieces: ThirteenthPiece[] = [];
    for (const a of (byPerson.get(person.id) ?? []).sort((x, y) => x.start_date.localeCompare(y.start_date))) {
      for (const w of spans) {
        const from = maxDate(a.start_date, yFrom, w.from, person.date_hired);
        const to = minDate(a.end_date ?? yTo, yTo, w.to, person.date_separated);
        if (!from || !to || to < from) continue;
        const post = postById.get(a.site_id);
        const rule = ruleFor(post, rules);
        const basis = c.typeOf(person)?.pay_basis ?? 'post_rate';
        const parts: RatePiece[] = post ? book.split(post, from, to, basis) : [{ from, to, rate: null }];
        for (const part of parts) {
          const months = monthsCovered(part.from, part.to);
          const days = rule ? Number(rule.days_per_month) * months : 0;
          const piece: ThirteenthPiece = {
            kind: 'projected', site_id: a.site_id, post: post?.name ?? 'A post that no longer exists', from: part.from, to: part.to, rate: part.rate,
            duty_hours: a.duty_hours, months, days, cutoffs: 0, basic: 0, share: 0,
          };
          const compiled = rule ? compiledFor(cache, rule) : null;
          if (!post) piece.problem = 'The post was not found';
          else if (!rule) piece.problem = `${post.name} has no pay rule`;
          else if (part.rate === null) piece.problem = noRate(post, part.from, basis);
          else if (compiled && firstError(compiled)) piece.problem = `The rule ${rule.name} has a formula to fix: ${firstError(compiled)}`;
          else {
            try {
              const lines = runLines(compiled!.lines, dutyVariables(rule, part.rate, days, a.duty_hours, a.shift_start, { premiums: c.premiumsFor(post.area_id), ndPct: c.settings.night_diff_pct }));
              piece.basic = money(lines.filter((l) => l.thirteenth && l.kind === 'earning').reduce((t, l) => t + l.amount, 0));
              piece.share = money(piece.basic / 12);
            } catch (e) {
              piece.problem = `${rule.name}: ${e instanceof Error ? e.message : String(e)}`;
            }
          }
          pieces.push(piece);
        }
      }
    }
    if (!pieces.length) continue;
    out.push(totalled(person, pieces));
  }
  return out;
}

function totalled(person: Person, pieces: ThirteenthPiece[]): ThirteenthRow {
  const sum = (kinds: ThirteenthPiece['kind'][], key: 'basic' | 'share') => money(pieces.filter((p) => kinds.includes(p.kind)).reduce((t, p) => t + p[key], 0));
  const released = sum(['released'], 'share');
  const projected = sum(['projected'], 'share');
  return {
    person, pieces: [...pieces].sort((a, b) => a.from.localeCompare(b.from) || a.kind.localeCompare(b.kind)),
    basic: sum(['released', 'projected'], 'basic'), amount: money(released + projected), released, projected,
    in_cutoffs: sum(['in_cutoff'], 'share'),
    problems: pieces.flatMap((p) => (p.problem ? [p.problem] : [])),
  };
}

/** The piece standing for the 13th month an employee's cutoffs paid with their own pay. */
export const IN_CUTOFF_POST = 'With each cutoff';

/**
 * The 13th month as payroll pays it: the basic pay published cutoffs released in the year, at each
 * post, plus the days of the payout no published cutoff covers yet, projected from the assignments
 * (labelled so). The 13th month that cutoffs from October paid with their own pay is shown apart: it
 * is not part of the payout.
 */
export function thirteenthFromPayroll(year: number, released: ReleasedBasis, people: Person[], assignments: Assignment[], posts: Post[], rules: PayRule[], rates: PayRate[], ctx?: Partial<PayContext>): ThirteenthRow[] {
  const gaps = uncovered(year, released.cutoffs, released.payout?.to);
  const projected = gaps.length ? thirteenthMonth(year, people, assignments, posts, rules, rates, gaps, ctx) : [];
  const pieces = new Map<string, ThirteenthPiece[]>(projected.map((r) => [r.person.id, r.pieces]));
  for (const x of released.rows) {
    const basic = money(Number(x.basic));
    const piece: ThirteenthPiece = {
      kind: 'released', site_id: x.site_id ?? 'none', post: x.post, from: x.from, to: x.to, rate: null, duty_hours: 0,
      months: monthsCovered(x.from, x.to), days: 0, cutoffs: Number(x.cutoffs), basic, share: money(basic / 12),
    };
    pieces.set(x.employee_id, [...(pieces.get(x.employee_id) ?? []), piece]);
  }
  for (const x of released.paid ?? []) {
    const piece: ThirteenthPiece = {
      kind: 'in_cutoff', site_id: 'in-cutoff', post: IN_CUTOFF_POST, from: x.from, to: x.to, rate: null, duty_hours: 0,
      months: monthsCovered(x.from, x.to), days: 0, cutoffs: Number(x.cutoffs), basic: money(Number(x.basic)), share: money(Number(x.amount)),
    };
    pieces.set(x.employee_id, [...(pieces.get(x.employee_id) ?? []), piece]);
  }
  const personById = new Map(people.map((p) => [p.id, p]));
  const out: ThirteenthRow[] = [];
  for (const [id, list] of pieces) {
    const person = personById.get(id);
    if (person && list.length) out.push(totalled(person, list));
  }
  return out;
}

// ---------------------------------------------------------------------------------- pay for a cutoff
/**
 * One row of the attendance sheet: a guard's duty at one post during the cutoff. Of its days, the
 * ones on a rest day, a special day, a regular holiday, or a holiday on a rest day are counted apart.
 */
export interface AttendanceRow {
  employee_no: string; name?: string; post_code?: string; post: string; site_id?: string; from: string; to: string; days: number; duty_hours: number; shift_start: string; leave_days?: number;
  rest_day?: number | null;
  rest_days?: number; special_days?: number; special_rest_days?: number; holiday_days?: number; holiday_rest_days?: number;
}
/** The sheet's column for the duties on each kind of day. */
export const KIND_COLUMN: Record<Exclude<DayKind, 'ordinary'>, 'rest_days' | 'special_days' | 'special_rest_days' | 'holiday_days' | 'holiday_rest_days'> = {
  rest: 'rest_days', special: 'special_days', special_rest: 'special_rest_days', holiday: 'holiday_days', holiday_rest: 'holiday_rest_days',
};
const KIND_COLUMNS = Object.values(KIND_COLUMN);
const noKinds = () => Object.fromEntries(KIND_COLUMNS.map((k) => [k, 0])) as Record<(typeof KIND_COLUMNS)[number], number>;
/** The duties of a row on each kind of day. */
export const rowCounts = (r: AttendanceRow): DayCounts =>
  Object.fromEntries(Object.entries(KIND_COLUMN).map(([kind, col]) => [kind, Number(r[col] ?? 0)])) as DayCounts;

/** The attendance sheet as scheduled: each assignment in the cutoff, with the rule's duty days for it. */
export function scheduleSheet(period: { start: string; end: string }, people: Person[], assignments: Assignment[], posts: Post[], rules: PayRule[]): AttendanceRow[] {
  const postById = new Map(posts.map((p) => [p.id, p]));
  const personById = new Map(people.map((p) => [p.id, p]));
  const rows: AttendanceRow[] = [];
  for (const a of assignments) {
    const person = personById.get(a.employee_id);
    const post = postById.get(a.site_id);
    if (!person || !post) continue;
    const from = maxDate(a.start_date, period.start, person.date_hired);
    const to = minDate(a.end_date ?? period.end, period.end, person.date_separated);
    if (!from || !to || to < from) continue;
    const rule = ruleFor(post, rules);
    rows.push({
      employee_no: person.employee_no, name: person.name, post_code: post.code ?? '', post: post.name, site_id: post.id, from, to,
      days: Math.round(scheduledDays(from, to, Number(rule?.days_per_month ?? 26))), duty_hours: a.duty_hours, shift_start: a.shift_start.slice(0, 5), leave_days: 0,
      rest_day: a.rest_day ?? null, ...noKinds(),
    });
  }
  return rows.sort((x, y) => x.post.localeCompare(y.post) || (x.name ?? '').localeCompare(y.name ?? '') || x.from.localeCompare(y.from));
}

export const SHEET_COLUMNS = ['employee_no', 'name', 'post_code', 'post', 'from', 'to', 'days', 'leave_days', 'duty_hours', 'shift_start', ...KIND_COLUMNS];

/** The cutoff's counted duties (cutoff_counted_duties()) and approved paid leave (cutoff_paid_leave()). */
export interface CountedDuties { employee_no: string; site_id: string; dates: string[] }
export interface PaidLeaveDay { employee_no: string; day: string; share: number | string }

/**
 * The attendance sheet from the time in and out: each assignment row of the schedule gets the duties
 * that count at its post within its dates, and the approved paid leave days in them (a day the guard
 * worked is paid as a duty, never also as leave). Each duty's day is looked up in the holiday
 * calendar for the post's area and against the assignment's rest day, and counted in its column.
 * Duties at a post with no assignment are returned apart, to be fixed before paying them.
 */
export function sheetFromDuties(schedule: AttendanceRow[], counted: CountedDuties[], leave: PaidLeaveDay[], ctx?: { holidays?: Holiday[]; posts?: Post[] }): { rows: AttendanceRow[]; unplaced: CountedDuties[] } {
  const used = new Set<string>();
  const key = (no: string, site: string) => `${no.toUpperCase()}|${site}`;
  const book = holidayBook(ctx?.holidays ?? []);
  const areaOf = new Map((ctx?.posts ?? []).map((p) => [p.id, p.area_id ?? null]));
  const rows = schedule.map((r) => {
    const no = r.employee_no.toUpperCase();
    const mine = counted.find((c) => c.employee_no.toUpperCase() === no && c.site_id === r.site_id);
    if (mine) used.add(key(mine.employee_no, mine.site_id));
    const worked = (mine?.dates ?? []).filter((d) => d >= r.from && d <= r.to);
    const anyDuty = new Set(counted.filter((c) => c.employee_no.toUpperCase() === no).flatMap((c) => c.dates));
    const leaveDays = leave.filter((l) => l.employee_no.toUpperCase() === no && l.day >= r.from && l.day <= r.to && !anyDuty.has(l.day)).reduce((t, l) => t + Number(l.share), 0);
    const kinds = noKinds();
    for (const d of worked) {
      const kind = dayKind(d, r.site_id ? areaOf.get(r.site_id) : null, r.rest_day, book);
      if (kind !== 'ordinary') kinds[KIND_COLUMN[kind]] += 1;
    }
    return { ...r, days: worked.length, leave_days: roundTo(leaveDays, 2), ...kinds };
  });
  return { rows, unplaced: counted.filter((c) => !used.has(key(c.employee_no, c.site_id))) };
}

/** Read an attendance sheet back (rows of text keyed by header), checking each value. */
export function readSheet(rows: Record<string, string>[], period: { start: string; end: string }): { rows: AttendanceRow[]; errors: { row: number; message: string }[] } {
  const norm = (h: string) => h.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  const ALIASES: Record<string, string> = {
    employee_number: 'employee_no', emp_no: 'employee_no', site: 'post', post_name: 'post', code: 'post_code', duty: 'duty_hours', shift: 'shift_start', start: 'shift_start',
    days_worked: 'days', duties: 'days', paid_leave: 'leave_days', leave: 'leave_days', paid_leave_days: 'leave_days',
    rd: 'rest_days', rest_day_duties: 'rest_days', sh: 'special_days', special_day_duties: 'special_days', sh_rd: 'special_rest_days',
    rh: 'holiday_days', regular_holiday_days: 'holiday_days', holiday_duties: 'holiday_days', rh_rd: 'holiday_rest_days',
  };
  const out: AttendanceRow[] = [];
  const errors: { row: number; message: string }[] = [];
  rows.forEach((raw, i) => {
    const r: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      const n = norm(k);
      r[ALIASES[n] ?? n] = String(v ?? '').trim();
    }
    const row = i + 2; // the header is line 1
    if (!r.employee_no) return;
    const days = Number(r.days);
    const leave = r.leave_days ? Number(r.leave_days) : 0;
    const duty = Number(r.duty_hours || 12);
    const from = r.from || period.start;
    const to = r.to || period.end;
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    const kinds = Object.fromEntries(KIND_COLUMNS.map((k) => [k, r[k] ? Number(r[k]) : 0])) as Record<(typeof KIND_COLUMNS)[number], number>;
    const special = Object.values(kinds).reduce((t, n) => t + n, 0);
    if (!r.post && !r.post_code) errors.push({ row, message: `${r.employee_no}: the post is missing` });
    else if (r.days === '' || !Number.isFinite(days) || days < 0) errors.push({ row, message: `${r.employee_no}: days must be a number of 0 or more` });
    else if (!Number.isFinite(leave) || leave < 0) errors.push({ row, message: `${r.employee_no}: paid leave days must be a number of 0 or more` });
    else if (![8, 12, 24].includes(duty)) errors.push({ row, message: `${r.employee_no}: a duty is 8, 12 or 24 hours` });
    else if (!iso.test(from) || !iso.test(to) || to < from) errors.push({ row, message: `${r.employee_no}: write the dates as YYYY-MM-DD, the first before the last` });
    else if (days > dayCount(from, to) * (duty === 24 ? 1 : 24 / duty)) errors.push({ row, message: `${r.employee_no}: ${days} duties do not fit between ${from} and ${to}` });
    else if (r.shift_start && !/^\d{1,2}:\d{2}$/.test(r.shift_start)) errors.push({ row, message: `${r.employee_no}: write the shift start as 18:00` });
    else if (leave > dayCount(from, to)) errors.push({ row, message: `${r.employee_no}: ${leave} days of leave do not fit between ${from} and ${to}` });
    else if (Object.values(kinds).some((n) => !Number.isFinite(n) || n < 0)) errors.push({ row, message: `${r.employee_no}: duties on rest days and holidays must be numbers of 0 or more` });
    else if (special > days) errors.push({ row, message: `${r.employee_no}: ${roundTo(special, 2)} duties on rest days and holidays are more than the ${days} duties` });
    else out.push({ employee_no: r.employee_no.toUpperCase(), name: r.name, post_code: r.post_code, post: r.post, from, to, days, duty_hours: duty, shift_start: r.shift_start || '06:00', leave_days: leave, ...kinds });
  });
  return { rows: out, errors };
}

export interface PayPiece {
  site_id: string; post: string; from: string; to: string; rate: number; days: number; leave_days: number; duty_hours: number; shift_start: string;
  /** duties on rest days and holidays (shares of the row's, by the piece's days) */
  counts: DayCounts;
  /** the 13th month this piece pays with the cutoff (from the setting's month), else 0 */
  thirteenth: number;
  lines: LineAmount[]; vars: Record<string, number>;
}
export interface PayResult {
  employee_no: string; name: string; posts: string[]; days: number; leave_days: number; regular_hours: number; overtime_hours: number; night_hours: number;
  /** duties on a holiday or special day, and on the rest day (a holiday on a rest day counts in both) */
  holiday_days: number; rest_days: number;
  lines: LineAmount[]; pieces: PayPiece[]; problems: string[];
}

/** Approved paid leave is paid at the post's basic rate for the rule's regular hours, and counts for the 13th month. */
export const PAID_LEAVE = { code: 'paid_leave', label: 'Paid leave' };
/** From the setting's month, each cutoff pays a twelfth of its own basic pay (the lines marked "13th month", and paid leave). */
export const THIRTEENTH_LINE = { code: 'thirteenth_month', label: '13th month pay' };

const addLine = (lines: LineAmount[], l: LineAmount) => {
  const same = lines.find((x) => x.code === l.code && x.label === l.label && x.kind === l.kind);
  if (same) same.amount = money(same.amount + l.amount);
  else lines.push({ ...l });
};

/**
 * Pay for a cutoff from its attendance: each row at its post's rule and rate (and its paid leave),
 * added up per guard. With the pay settings: the rate falls back to the region's minimum wage (or is
 * it, for a type paid the minimum wage); the duties on holidays and rest days earn the area's
 * premiums; the employee type's allowances are added; and from the setting's month each piece pays a
 * twelfth of its basic pay as the 13th month.
 */
export function computePay(rows: AttendanceRow[], people: Person[], posts: Post[], rules: PayRule[], rates: PayRate[], ctx?: Partial<PayContext>): PayResult[] {
  const personByNo = new Map(people.map((p) => [p.employee_no.toUpperCase(), p]));
  const lower = (s?: string | null) => (s ?? '').trim().toLowerCase();
  const findPost = (r: AttendanceRow) =>
    (r.site_id && posts.find((p) => p.id === r.site_id)) ||
    (r.post_code && posts.find((p) => lower(p.code) === lower(r.post_code))) ||
    posts.find((p) => lower(p.name) === lower(r.post));
  const c = payContext(ctx);
  const month = c.settings.thirteenth_cutoff_month;
  const book = rateBook(rates, c.regional);
  const cache = new Map<string, Compiled>();
  const results = new Map<string, PayResult>();
  for (const r of rows) {
    const person = personByNo.get(r.employee_no.toUpperCase());
    const key = r.employee_no.toUpperCase();
    const res = results.get(key) ?? {
      employee_no: key, name: person?.name ?? r.name ?? '', posts: [], days: 0, leave_days: 0, regular_hours: 0, overtime_hours: 0, night_hours: 0,
      holiday_days: 0, rest_days: 0, lines: [], pieces: [], problems: [],
    };
    results.set(key, res);
    const post = findPost(r);
    if (!person) { res.problems.push(`No employee has the number ${key}`); continue; }
    if (!post) { res.problems.push(`No post called ${r.post || r.post_code}`); continue; }
    if (!res.posts.includes(post.name)) res.posts.push(post.name);
    const rule = ruleFor(post, rules);
    if (!rule) { res.problems.push(`${post.name} has no pay rule`); continue; }
    const compiled = compiledFor(cache, rule);
    if (firstError(compiled)) { res.problems.push(`The rule ${rule.name} has a formula to fix: ${firstError(compiled)}`); continue; }
    const type = c.typeOf(person);
    const basis = type?.pay_basis ?? 'post_rate';
    const table = c.premiumsFor(post.area_id);
    const rowKinds = rowCounts(r);
    const total = dayCount(r.from, r.to);
    for (const part of cutPieces(book.split(post, r.from, r.to, basis), thirteenthCuts(r.from, r.to, month))) {
      if (part.rate === null) { res.problems.push(noRate(post, part.from, basis)); continue; }
      const share = dayCount(part.from, part.to) / total;
      const days = r.days * share;
      const leave = (r.leave_days ?? 0) * share;
      const counts = Object.fromEntries(Object.entries(rowKinds).map(([k, n]) => [k, Number(n) * share])) as DayCounts;
      const vars = dutyVariables(rule, part.rate, days, r.duty_hours, r.shift_start, { counts, premiums: table, ndPct: c.settings.night_diff_pct });
      let lines: LineAmount[];
      try {
        lines = runLines(compiled.lines, vars);
      } catch (e) {
        res.problems.push(`${rule.name}: ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      if (leave > 0) lines.push({ ...PAID_LEAVE, kind: 'earning', thirteenth: true, amount: money(part.rate * Number(rule.regular_hours) * leave) });
      for (const a of type?.allowances ?? []) {
        if (a.per === 'duty' && Number(a.amount) > 0 && days > 0) lines.push({ code: a.code, label: a.label, kind: 'earning', thirteenth: false, amount: money(Number(a.amount) * days) });
      }
      const thirteenth = paysOwnThirteenth(part.from, month) ? money(thirteenthBasic(lines) / 12) : 0;
      if (thirteenth > 0) lines.push({ ...THIRTEENTH_LINE, kind: 'earning', thirteenth: false, amount: thirteenth });
      res.pieces.push({ site_id: post.id, post: post.name, from: part.from, to: part.to, rate: part.rate, days, leave_days: leave, duty_hours: r.duty_hours, shift_start: r.shift_start, counts, thirteenth, lines, vars });
      res.days += days;
      res.leave_days += leave;
      res.regular_hours += vars.regular_hours;
      res.overtime_hours += vars.overtime_hours;
      res.night_hours += vars.night_hours;
      res.holiday_days += vars.holiday_days + vars.special_days;
      res.rest_days += vars.rest_days;
      for (const l of lines) addLine(res.lines, l);
    }
  }
  // allowances once a cutoff: for whoever had a duty in it
  for (const res of results.values()) {
    const type = c.typeOf(personByNo.get(res.employee_no));
    if (res.problems.length || res.days <= 0) continue;
    for (const a of type?.allowances ?? []) {
      if (a.per === 'cutoff' && Number(a.amount) > 0) addLine(res.lines, { code: a.code, label: a.label, kind: 'earning', thirteenth: false, amount: money(Number(a.amount)) });
    }
  }
  return [...results.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Lines with these codes fill the payslip's own columns; any other line is shown under its name. */
const PAYSLIP_COLUMN: Record<string, string> = { basic: 'basic_pay', overtime: 'overtime_pay', night_diff: 'night_diff_pay', holiday: 'holiday_pay', allowances: 'allowances', allowance: 'allowances' };
const DEDUCTION_COLUMN: Record<string, string> = { sss: 'sss', philhealth: 'philhealth', phic: 'philhealth', pagibig: 'pagibig', hdmf: 'pagibig', tax: 'withholding_tax', withholding_tax: 'withholding_tax', loans: 'loans', loan: 'loans' };

/** The basic pay a set of lines gives the 13th month: the earnings its rule marks "13th month", and paid leave. */
export const thirteenthBasic = (lines: LineAmount[]) => money(lines.filter((l) => l.kind === 'earning' && l.thirteenth).reduce((t, l) => t + l.amount, 0));

/** A computed result as a row of the payroll file, which import_payslips() reads, with the posts it was earned at. */
export function toPayrollRow(r: PayResult): Record<string, string | number | object[]> {
  const out: Record<string, string | number | object[]> = {
    employee_no: r.employee_no, site_name: r.posts.join(', '), days_worked: roundTo(r.days + r.leave_days, 2), hours_worked: roundTo(r.regular_hours, 2),
    overtime_hours: roundTo(r.overtime_hours, 2), night_diff_hours: roundTo(r.night_hours, 2),
  };
  for (const l of r.lines) {
    const key = l.kind === 'deduction' ? DEDUCTION_COLUMN[l.code] ?? `deduction: ${l.label}` : PAYSLIP_COLUMN[l.code] ?? `earning: ${l.label}`;
    out[key] = money(Number(out[key] ?? 0) + l.amount);
  }
  out.thirteenth_basic = thirteenthBasic(r.lines);
  out.posts_detail = r.pieces.map((p) => ({
    site_id: p.site_id, post: p.post, from: p.from, to: p.to, rate: p.rate, days: roundTo(p.days, 2), leave_days: roundTo(p.leave_days, 2), basic: thirteenthBasic(p.lines),
    thirteenth: p.thirteenth,
  }));
  out.remarks = r.pieces.map(pieceRemark).join('; ');
  return out;
}

const count = (n: number, one: string, many: string) => `${roundTo(n, 2)} ${roundTo(n, 2) === 1 ? one : many}`;
/** "Main Gate: 13 duties of 12 hours (1 on a holiday, 2 on rest days) and 1 day of paid leave at ₱100.00 an hour" */
export function pieceRemark(p: PayPiece): string {
  const n = (k: keyof DayCounts) => Number(p.counts?.[k] ?? 0);
  const holidays = roundTo(n('special') + n('special_rest') + n('holiday') + n('holiday_rest'), 2);
  const rest = roundTo(n('rest') + n('special_rest') + n('holiday_rest'), 2);
  const kinds = [holidays ? count(holidays, 'on a holiday', 'on holidays') : '', rest ? count(rest, 'on a rest day', 'on rest days') : ''].filter(Boolean).join(', ');
  return `${p.post}: ${count(p.days, 'duty', 'duties')} of ${p.duty_hours} hours${kinds ? ` (${kinds})` : ''}${p.leave_days ? ` and ${count(p.leave_days, 'day', 'days')} of paid leave` : ''} at ₱${p.rate.toFixed(2)} an hour`;
}

/** The same row for a spreadsheet: the posts stay in the remarks. */
export const toPayrollCsvRow = (r: PayResult) => {
  const { posts_detail: _posts, ...rest } = toPayrollRow(r);
  return rest;
};

/** CSV for a spreadsheet. A text cell that starts like a formula gets a ' so the sheet shows it as text. */
export function toCsv(rows: Record<string, unknown>[], headers?: string[]): string {
  const head = headers ?? [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const cell = (v: unknown) => {
    let s = v === null || v === undefined ? '' : String(v);
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s) && !/^-?\d/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return `${[head.map(cell).join(','), ...rows.map((r) => head.map((h) => cell(r[h])).join(','))].join('\n')}\n`;
}

/** The sample's duties beyond ordinary days: one on a regular holiday and two on the rest day. */
export const SAMPLE_COUNTS: DayCounts = { holiday: 1, rest: 2 };

/** A sample run for the rule editor: ₱100 an hour, 13 duties of 12 hours from 6pm, one on a regular holiday and two on the rest day. */
export function sampleRun(rule: PayRule, rate = 100, days = 13, dutyLength = 12, shiftStart = '18:00', extra: DutyExtras = { counts: SAMPLE_COUNTS }) {
  const compiled = compileLines(rule.formulas);
  const vars = dutyVariables(rule, rate, days, dutyLength, shiftStart, extra);
  if (Object.keys(compiled.errors).length) return { vars, lines: [] as LineAmount[], errors: compiled.errors };
  try {
    return { vars, lines: runLines(compiled.lines, vars), errors: compiled.errors };
  } catch (e) {
    return { vars, lines: [] as LineAmount[], errors: { [-1]: e instanceof Error ? e.message : String(e) } as Record<number, string> };
  }
}
