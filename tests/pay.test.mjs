// Unit tests for the pay engine (src/lib/pay.ts). Run: npm run test:pay
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseFormula, evaluate, compileLines, runLines, nightOverlap, nightHoursPerDuty, dutyVariables, monthsCovered,
  scheduledDays, thirteenthMonth, scheduleSheet, readSheet, computePay, toPayrollRow, toCsv, ruleFor, rateBook, VARIABLES, shiftSlots, timeLabel,
  uncovered, thirteenthFromPayroll, toPayrollCsvRow, thirteenthBasic, premiums, dayKind, holidayBook, sheetFromDuties, sampleRun,
  thirteenthCuts, cutPieces, LABOR_CODE, SHEET_COLUMNS, IN_CUTOFF_POST,
} from '../src/lib/pay.ts';

const NAMES = new Set(VARIABLES.map((v) => v.name));
const calc = (src, vars = {}) => evaluate(parseFormula(src, new Set([...NAMES, ...Object.keys(vars)])), vars);
const STANDARD = [
  { code: 'basic', label: 'Basic pay', formula: 'rate * regular_hours', kind: 'earning', thirteenth: true },
  { code: 'overtime', label: 'Overtime pay', formula: 'rate * 125% * overtime_hours', kind: 'earning' },
  { code: 'night_diff', label: 'Night differential', formula: 'rate * 10% * night_hours', kind: 'earning' },
];
const rule = (over = {}) => ({ id: 'r1', client_id: 'c1', name: 'Acme', is_default: true, regular_hours: 8, night_diff: 'last_shift', night_diff_hours: 8, days_per_month: 26, formulas: STANDARD, ...over });

test('formulas: arithmetic, percent, functions', () => {
  assert.equal(calc('2 + 3 * 4'), 14);
  assert.equal(calc('(2 + 3) * 4'), 20);
  assert.equal(calc('10%'), 0.1);
  assert.equal(calc('-2^2'), -4);
  assert.equal(calc('2^3^2'), 512);
  assert.equal(calc('rate * 125% * overtime_hours', { rate: 100, overtime_hours: 52 }), 6500);
  assert.equal(calc('if(days > 10, 1, 2)', { days: 13 }), 1);
  assert.equal(calc('min(3, 1, 2) + max(4, 9)'), 10);
  assert.equal(calc('round(2.345, 2)'), 2.35);
  assert.equal(calc('round(-2.5)'), -3);
  assert.equal(calc('floor(2.9) + ceil(2.1) + abs(-1)'), 6);
  assert.equal(calc('RATE * 2', { rate: 5 }), 10, 'names ignore capital letters');
});

test('formulas: mistakes are explained', () => {
  assert.throws(() => calc('rat * 2'), /Unknown name "rat" at character 1/);
  assert.throws(() => calc('(rate * 2', { rate: 1 }), /Missing "\)" at the end/);
  assert.throws(() => calc('rate *', { rate: 1 }), /ends too early/);
  assert.throws(() => calc('rate $ 2', { rate: 1 }), /"\$" cannot be used/);
  assert.throws(() => calc('sqrt(4)'), /no function "sqrt"/);
  assert.throws(() => calc('round()'), /round\(\) takes 1 to 2 values/);
  assert.throws(() => calc('1 / 0'), /Division by zero/);
  assert.throws(() => calc(''), /Write a formula/);
});

test('rule lines use the codes of the lines above them, and codes are checked', () => {
  const ok = compileLines([...STANDARD, { code: 'cola', label: 'COLA', formula: 'days * 25' }, { code: 'bonus', label: 'Night bonus', formula: 'night_diff * 50%' }]);
  assert.deepEqual(ok.errors, {});
  const out = runLines(ok.lines, dutyVariables(rule(), 100, 13, 12, '18:00'));
  assert.deepEqual(out.map((l) => [l.code, l.amount]), [['basic', 10400], ['overtime', 6500], ['night_diff', 1040], ['cola', 325], ['bonus', 520]]);
  const bad = compileLines([
    { code: 'rate', label: 'x', formula: '1' },
    { code: 'Basic Pay', label: 'x', formula: '1' },
    { code: 'a', label: 'A', formula: '1' },
    { code: 'a', label: 'B', formula: '2' },
    { code: 'b', label: 'B', formula: 'later * 2' },
    { code: 'later', label: 'L', formula: '1' },
  ]);
  assert.match(bad.errors[0], /already a name/);
  assert.match(bad.errors[1], /small letters/);
  assert.match(bad.errors[3], /already uses the code "a"/);
  assert.match(bad.errors[4], /Unknown name "later"/, 'a line cannot use a line below it');
  assert.equal(bad.errors[5], undefined);
});

test('night differential: the last guard of the day earns 8 hours', () => {
  const last = { night_diff: 'last_shift', night_diff_hours: 8 };
  assert.equal(nightHoursPerDuty(last, '06:00', 24), 8, '24-hour duty');
  assert.equal(nightHoursPerDuty(last, '18:00', 12), 8, '12-hour shift from 6pm');
  assert.equal(nightHoursPerDuty(last, '06:00', 12), 0, '12-hour day shift');
  assert.equal(nightHoursPerDuty(last, '22:00', 8), 8, '8-hour shift from 10pm');
  assert.equal(nightHoursPerDuty(last, '14:00', 8), 0, '8-hour afternoon shift');
  assert.equal(nightHoursPerDuty(last, '06:00', 8), 0, '8-hour morning shift');
  assert.equal(nightHoursPerDuty(last, '19:00', 12), 8, '12-hour shift from 7pm');
  assert.equal(nightHoursPerDuty(last, '23:00', 8), 8, '8-hour shift from 11pm');
  assert.equal(nightHoursPerDuty(last, '15:00', 8), 0, '8-hour shift to 11pm');
  const law = { night_diff: 'night_hours', night_diff_hours: 8 };
  assert.equal(nightHoursPerDuty(law, '15:00', 8), 1, 'Labor Code: 10pm to 11pm');
  assert.equal(nightHoursPerDuty(law, '23:00', 8), 7);
  assert.equal(nightHoursPerDuty(law, '00:00', 24), 8, 'midnight to midnight: two parts of the night');
  assert.equal(nightHoursPerDuty({ night_diff: 'none', night_diff_hours: 8 }, '18:00', 12), 0);
  assert.equal(nightOverlap('18:00', 12), 8);
});

test('a 12-hour night guard at ₱100 an hour for 13 duties', () => {
  const v = dutyVariables(rule(), 100, 13, 12, '18:00');
  assert.deepEqual(v, { rate: 100, daily_rate: 800, days: 13, duty_length: 12, duty_hours: 156, regular_hours: 104, overtime_hours: 52, night_hours: 104,
    ot_rate: 1.25, nd_rate: 0.1, holiday_days: 0, special_days: 0, rest_days: 0, holiday_premium: 0, restday_premium: 0 }, 'with no pay settings: the Labor Code\'s rates, and no holidays');
  const day = dutyVariables(rule(), 100, 13, 12, '06:00');
  assert.equal(day.night_hours, 0, 'the day shift earns no night differential');
});

test('months and scheduled days', () => {
  assert.equal(monthsCovered('2026-01-01', '2026-03-31'), 3);
  assert.equal(monthsCovered('2026-04-16', '2026-04-30'), 0.5);
  assert.equal(monthsCovered('2026-02-01', '2026-02-28'), 1);
  assert.equal(Math.round(scheduledDays('2026-11-01', '2026-11-15', 26)), 13);
});

// The example from Bannuar: DEMO-0001 at Area1 (₱100/h) Jan to Mar, Area2 (₱90/h) Apr to Oct, Area3 (₱150/h) Nov to Dec
const posts = [
  { id: 'a1', name: 'Area1', code: 'A1', client_id: 'c1', pay_rule_id: null },
  { id: 'a2', name: 'Area2', code: 'A2', client_id: 'c1', pay_rule_id: null },
  { id: 'a3', name: 'Area3', code: 'A3', client_id: 'c1', pay_rule_id: null },
];
const rates = [
  { site_id: 'a1', client_id: null, effective_from: '2026-01-01', hourly_rate: 100 },
  { site_id: 'a2', client_id: null, effective_from: '2026-01-01', hourly_rate: 90 },
  { site_id: 'a3', client_id: null, effective_from: '2026-01-01', hourly_rate: 150 },
];
const juan = { id: 'e1', employee_no: 'DEMO-0001', name: 'Demo Juan S. Dela Cruz', date_hired: '2019-02-01', date_separated: null };
const history = [
  { employee_id: 'e1', site_id: 'a1', start_date: '2026-01-01', end_date: '2026-03-31', duty_hours: 12, shift_start: '06:00:00' },
  { employee_id: 'e1', site_id: 'a2', start_date: '2026-04-01', end_date: '2026-10-31', duty_hours: 12, shift_start: '18:00:00' },
  { employee_id: 'e1', site_id: 'a3', start_date: '2026-11-01', end_date: null, duty_hours: 12, shift_start: '06:00:00' },
];

test('13th month: pro-rated at each post, then added up (the DEMO-0001 example)', () => {
  const [row] = thirteenthMonth(2026, [juan], history, posts, [rule()], rates);
  assert.deepEqual(row.pieces.map((p) => [p.post, p.from, p.to, p.rate, p.months, p.basic, p.share]), [
    ['Area1', '2026-01-01', '2026-03-31', 100, 3, 62400, 5200],
    ['Area2', '2026-04-01', '2026-10-31', 90, 7, 131040, 10920],
    ['Area3', '2026-11-01', '2026-12-31', 150, 2, 62400, 5200],
  ]);
  assert.equal(row.amount, 21320);
  assert.deepEqual(row.problems, []);
});

test('13th month: a rate change, a separation, a missing rate and earlier years', () => {
  const r2 = [...rates, { site_id: 'a2', client_id: null, effective_from: '2026-07-01', hourly_rate: 95 }];
  const [row] = thirteenthMonth(2026, [juan], history, posts, [rule()], r2);
  assert.deepEqual(row.pieces.map((p) => [p.post, p.from, p.to, p.rate]).slice(1, 3), [['Area2', '2026-04-01', '2026-06-30', 90], ['Area2', '2026-07-01', '2026-10-31', 95]]);
  const [left] = thirteenthMonth(2026, [{ ...juan, date_separated: '2026-02-15' }], history, posts, [rule()], rates);
  assert.equal(left.pieces.length, 1);
  assert.equal(left.pieces[0].to, '2026-02-15');
  const [noRate] = thirteenthMonth(2026, [juan], history, posts, [rule()], rates.filter((r) => r.site_id !== 'a3'));
  assert.match(noRate.problems[0], /Area3 has no hourly rate on 2026-11-01/);
  assert.equal(thirteenthMonth(2025, [juan], history, posts, [rule()], rates).length, 0, 'no assignment in 2025');
  const clientRate = [{ site_id: null, client_id: 'c1', effective_from: '2026-01-01', hourly_rate: 80 }];
  assert.equal(rateBook(clientRate).on(posts[0], '2026-05-01'), 80, 'a post without its own rate uses its client\'s');
});

test('rule for a post: its own, its client default, the agency default', () => {
  const agency = rule({ id: 'std', client_id: null, name: 'Standard' });
  const client = rule({ id: 'acme', client_id: 'c1' });
  const special = rule({ id: 'night', client_id: 'c1', is_default: false });
  assert.equal(ruleFor({ ...posts[0], pay_rule_id: 'night' }, [agency, client, special]).id, 'night');
  assert.equal(ruleFor(posts[0], [agency, client, special]).id, 'acme');
  assert.equal(ruleFor({ ...posts[0], client_id: 'other' }, [agency, client]).id, 'std');
});

test('a cutoff: the schedule, the sheet read back, and pay with night differential', () => {
  const sheet = scheduleSheet({ start: '2026-11-01', end: '2026-11-15' }, [juan], history, posts, [rule()]);
  assert.deepEqual(sheet.map((r) => [r.employee_no, r.post, r.from, r.to, r.days, r.duty_hours, r.shift_start]), [['DEMO-0001', 'Area3', '2026-11-01', '2026-11-15', 13, 12, '06:00']]);
  const csv = toCsv(sheet.map((r) => ({ ...r, shift_start: '18:00' })));
  assert.match(csv.split('\n')[0], /employee_no,name,post_code,post,site_id,from,to,days,duty_hours,shift_start/);
  const back = readSheet([{ 'Employee number': 'demo-0001', Post: 'Area3', From: '2026-11-01', To: '2026-11-15', Days: '13', 'Duty hours': '12', 'Shift start': '18:00' }], { start: '2026-11-01', end: '2026-11-15' });
  assert.deepEqual(back.errors, []);
  const [pay] = computePay(back.rows, [juan], posts, [rule({ formulas: [...STANDARD, { code: 'cola', label: 'COLA', formula: 'days * 25' }, { code: 'insurance', label: 'Insurance', formula: '50', kind: 'deduction' }] })], rates);
  assert.deepEqual(pay.problems, []);
  assert.deepEqual(pay.lines.map((l) => [l.code, l.amount]), [['basic', 15600], ['overtime', 9750], ['night_diff', 1560], ['cola', 325], ['insurance', 50]]);
  const row = toPayrollRow(pay);
  assert.equal(row.basic_pay, 15600);
  assert.equal(row.overtime_pay, 9750);
  assert.equal(row.night_diff_pay, 1560);
  assert.equal(row.night_diff_hours, 104);
  assert.equal(row['earning: COLA'], 325);
  assert.equal(row['deduction: Insurance'], 50);
  assert.match(row.remarks, /Area3: 13 duties of 12 hours at ₱150.00 an hour/);
});

test('the attendance sheet: mistakes are listed by line', () => {
  const p = { start: '2026-11-01', end: '2026-11-15' };
  const { rows, errors } = readSheet([
    { employee_no: 'G-1', post: 'Area1', days: 'x' },
    { employee_no: 'G-2', post: 'Area1', days: '40', duty_hours: '24' },
    { employee_no: 'G-3', post: 'Area1', days: '5', duty_hours: '10' },
    { employee_no: 'G-4', post: '', days: '5' },
    { employee_no: 'G-5', post: 'Area1', days: '5', from: '11/01/2026' },
    { employee_no: '', post: 'Area1', days: '5' },
    { employee_no: 'G-6', post: 'Area1', days: '5' },
  ], p);
  assert.deepEqual(errors.map((e) => e.row), [2, 3, 4, 5, 6]);
  assert.deepEqual(rows.map((r) => [r.employee_no, r.from, r.to, r.duty_hours]), [['G-6', '2026-11-01', '2026-11-15', 12]]);
  const [unknown] = computePay([{ employee_no: 'NOPE', post: 'Area1', from: p.start, to: p.end, days: 5, duty_hours: 12, shift_start: '06:00' }], [juan], posts, [rule()], rates);
  assert.match(unknown.problems[0], /No employee has the number NOPE/);
});

test('CSV cells are quoted, and text that looks like a formula stays text', () => {
  const csv = toCsv([{ a: 'Dela Cruz, Juan', b: 'say "hi"', c: '=HYPERLINK("x")', d: -5 }]);
  assert.equal(csv, 'a,b,c,d\n"Dela Cruz, Juan","say ""hi""","\'=HYPERLINK(""x"")",-5\n');
});

test('shift choices for 8, 12 and 24-hour duties', () => {
  assert.deepEqual(shiftSlots(12, '06:00:00').map((x) => [x.label, x.night]), [['6:00 AM to 6:00 PM', false], ['6:00 PM to 6:00 AM', true]]);
  assert.deepEqual(shiftSlots(8, '06:00').map((x) => [x.start, x.night]), [['06:00', false], ['14:00', false], ['22:00', true]]);
  assert.deepEqual(shiftSlots(24, '07:00').map((x) => [x.label, x.night]), [['24 hours from 7:00 AM', true]]);
  assert.equal(timeLabel('00:00'), '12:00 AM');
  assert.equal(timeLabel('12:30'), '12:30 PM');
});

// ---------------------------------------------------------------------------------- pay from attendance, and the 13th month as released
const DEDUCTIONS = [
  { code: 'sss', label: 'SSS', formula: 'min(max(round((basic + overtime + night_diff) * 2 / 500) * 500, 5000), 35000) * 5% / 2', kind: 'deduction' },
  { code: 'philhealth', label: 'PhilHealth', formula: 'min(max(basic * 2, 10000), 100000) * 2.5% / 2', kind: 'deduction' },
  { code: 'pagibig', label: 'Pag-IBIG', formula: 'min(basic * 2, 10000) * 2% / 2', kind: 'deduction' },
];

test('a cutoff with paid leave: paid at the basic rate, counted for the 13th month, never twice', () => {
  const row = { employee_no: 'DEMO-0001', post: 'Area3', site_id: 'a3', from: '2026-11-01', to: '2026-11-15', days: 11, leave_days: 2, duty_hours: 12, shift_start: '06:00' };
  const [pay] = computePay([row], [juan], posts, [rule()], rates);
  assert.deepEqual(pay.problems, []);
  const leave = pay.lines.find((l) => l.code === 'paid_leave');
  assert.equal(leave.amount, 150 * 8 * 2, 'two days at ₱150 × 8 regular hours');
  assert.equal(leave.thirteenth, true);
  assert.equal(thirteenthBasic(pay.lines), 150 * 8 * 11 + 2400, 'basic pay and paid leave count; overtime does not');
  const out = toPayrollRow(pay);
  assert.equal(out.days_worked, 13, 'days on the payslip include the paid leave');
  assert.equal(out['earning: Paid leave'], 2400);
  assert.equal(out.thirteenth_basic, 15600);
  assert.deepEqual(out.posts_detail, [{ site_id: 'a3', post: 'Area3', from: '2026-11-01', to: '2026-11-15', rate: 150, days: 11, leave_days: 2, basic: 15600, thirteenth: 0 }]);
  assert.match(out.remarks, /11 duties of 12 hours and 2 days of paid leave at ₱150.00/);
  assert.equal('posts_detail' in toPayrollCsvRow(pay), false, 'the spreadsheet keeps the posts in the remarks');
  const back = readSheet([{ employee_no: 'DEMO-0001', post: 'Area3', from: '2026-11-01', to: '2026-11-15', days: '0', leave_days: '16', duty_hours: '12' }], { start: '2026-11-01', end: '2026-11-15' });
  assert.match(back.errors[0]?.message ?? '', /16 days of leave do not fit between 2026-11-01 and 2026-11-15/);
});

test('deduction lines of a rule fill the payslip\'s SSS, PhilHealth and Pag-IBIG columns', () => {
  const r = rule({ formulas: [...STANDARD, ...DEDUCTIONS] });
  const row = { employee_no: 'DEMO-0001', post: 'Area1', site_id: 'a1', from: '2026-03-01', to: '2026-03-15', days: 13, duty_hours: 12, shift_start: '06:00' };
  const [pay] = computePay([row], [juan], posts, [r], rates);
  // basic 100 × 8 × 13 = 10,400; overtime 100 × 125% × 52 = 6,500; monthly 33,800 → MSC ₱34,000 → SSS 1,700 a month
  assert.deepEqual(pay.lines.filter((l) => l.kind === 'deduction').map((l) => [l.code, l.amount]), [['sss', 850], ['philhealth', 260], ['pagibig', 100]]);
  const out = toPayrollRow(pay);
  assert.equal(out.sss, 850);
  assert.equal(out.philhealth, 260);
  assert.equal(out.pagibig, 100);
  assert.equal(out['deduction: SSS'], undefined);
});

test('the days of a year no released cutoff covers', () => {
  assert.deepEqual(uncovered(2026, []), [{ from: '2026-01-01', to: '2026-12-31' }]);
  const halves = [];
  for (let m = 1; m <= 10; m++) {
    const mm = String(m).padStart(2, '0');
    halves.push({ from: `2026-${mm}-01`, to: `2026-${mm}-15` }, { from: `2026-${mm}-16`, to: new Date(Date.UTC(2026, m, 0)).toISOString().slice(0, 10) });
  }
  assert.deepEqual(uncovered(2026, halves), [{ from: '2026-11-01', to: '2026-12-31' }]);
  assert.deepEqual(uncovered(2026, halves.filter((h) => h.from !== '2026-06-01')), [{ from: '2026-06-01', to: '2026-06-15' }, { from: '2026-11-01', to: '2026-12-31' }], 'a cutoff not published yet in the middle of the year');
  assert.deepEqual(uncovered(2026, [{ from: '2025-12-16', to: '2026-01-15' }]), [{ from: '2026-01-16', to: '2026-12-31' }], 'a cutoff that starts the year before');
});

test('13th month from released payroll: what was paid, post by post, then the rest projected', () => {
  const halves = [];
  for (let m = 1; m <= 10; m++) {
    const mm = String(m).padStart(2, '0');
    halves.push({ from: `2026-${mm}-01`, to: `2026-${mm}-15` }, { from: `2026-${mm}-16`, to: new Date(Date.UTC(2026, m, 0)).toISOString().slice(0, 10) });
  }
  // what published cutoffs paid DEMO-0001: 26 duties a month at Area1 and Area2, except 2 duties he missed in June
  const released = { cutoffs: halves, rows: [
    { employee_id: 'e1', site_id: 'a1', post: 'Area1', from: '2026-01-01', to: '2026-03-31', basic: 62400, cutoffs: 6 },
    { employee_id: 'e1', site_id: 'a2', post: 'Area2', from: '2026-04-01', to: '2026-10-31', basic: 131040 - 2 * 720, cutoffs: 14 },
  ] };
  const [row] = thirteenthFromPayroll(2026, released, [juan], history, posts, [rule()], rates);
  assert.deepEqual(row.pieces.map((p) => [p.kind, p.post, p.from, p.to, p.basic, p.share]), [
    ['released', 'Area1', '2026-01-01', '2026-03-31', 62400, 5200],
    ['released', 'Area2', '2026-04-01', '2026-10-31', 129600, 10800],
    ['projected', 'Area3', '2026-11-01', '2026-12-31', 62400, 5200],
  ]);
  assert.equal(row.released, 16000);
  assert.equal(row.projected, 5200);
  assert.equal(row.amount, 21200, 'the 2 missed duties lower it from the schedule\'s ₱21,320');
  // a guard with no assignment left this year, paid in January only
  const pedro = { id: 'e9', employee_no: 'DEMO-0009', name: 'Pedro', date_hired: '2020-01-01', date_separated: '2026-01-31' };
  const [gone] = thirteenthFromPayroll(2026, { cutoffs: halves, rows: [{ employee_id: 'e9', site_id: null, post: 'No post', from: '2026-01-01', to: '2026-01-31', basic: 18000, cutoffs: 2 }] }, [pedro], [], posts, [rule()], rates);
  assert.equal(gone.amount, 1500);
  assert.equal(gone.projected, 0);
  // nothing published yet: all projected, the same as the schedule
  const [early] = thirteenthFromPayroll(2026, { cutoffs: [], rows: [] }, [juan], history, posts, [rule()], rates);
  assert.equal(early.amount, 21320);
  assert.equal(early.released, 0);
});


// ---------------------------------------------------------------------------------- the payroll adjustments (November 2026)
// Bannuar: the basic rate is the region's minimum wage; holiday, rest-day and overtime rates by area;
// janitors with a supply allowance, supervisors with SUP; the 13th month paid in each cutoff from October.
const PREMIUM_LINES = [
  { code: 'basic', label: 'Basic pay', formula: 'rate * regular_hours', kind: 'earning', thirteenth: true },
  { code: 'overtime', label: 'Overtime pay', formula: 'rate * ot_rate * overtime_hours', kind: 'earning' },
  { code: 'night_diff', label: 'Night differential', formula: 'rate * nd_rate * night_hours', kind: 'earning' },
  { code: 'holiday', label: 'Holiday premium', formula: 'holiday_premium', kind: 'earning' },
  { code: 'rest_day', label: 'Rest day premium', formula: 'restday_premium', kind: 'earning' },
];
const premiumRule = (over = {}) => rule({ formulas: PREMIUM_LINES, ...over });
const R1 = 'region-1';
const areas = [{ id: 'lu', name: 'La Union', wage_region_id: R1 }, { id: 'bg', name: 'Baguio', wage_region_id: 'car' }];
const wages = [
  { wage_region_id: R1, effective_from: '2026-01-01', daily_wage: 560 },
  { wage_region_id: R1, effective_from: '2026-11-10', daily_wage: 600 },
  { wage_region_id: 'car', effective_from: '2026-01-01', daily_wage: 520 },
];
const lobby = { id: 'p-lobby', name: 'Lobby', code: 'LB', client_id: 'c1', pay_rule_id: null, area_id: 'lu' };
const gate = { id: 'p-gate', name: 'Gate', code: 'GT', client_id: 'c1', pay_rule_id: null, area_id: 'lu' };
const hill = { id: 'p-hill', name: 'Hill', code: 'HL', client_id: 'c2', pay_rule_id: null, area_id: 'bg' };
const gateRate = [{ site_id: 'p-gate', client_id: null, effective_from: '2026-01-01', hourly_rate: 100 }];
const TYPES = [
  { code: 'guard', name: 'Security guard', pay_basis: 'post_rate', allowances: [] },
  { code: 'supervisor', name: 'Supervisor', pay_basis: 'post_rate', allowances: [{ code: 'sup', label: 'Supervisory allowance (SUP)', amount: 50, per: 'duty' }] },
  { code: 'janitor', name: 'Janitor', pay_basis: 'minimum_wage', allowances: [{ code: 'supply_allowance', label: 'Supply allowance', amount: 300, per: 'cutoff' }] },
];
const ctx = (over = {}) => ({ areas, wages, premiums: [{ ...LABOR_CODE, id: 'std', name: 'Standard', is_default: true, area_ids: [] }], holidays: [], settings: { night_diff_pct: 10, thirteenth_cutoff_month: null }, types: TYPES, ...over });
const guard = { id: 'g1', employee_no: 'G-1', name: 'Gina', date_hired: '2020-01-01', employee_type: 'guard' };
const boss = { id: 'g2', employee_no: 'G-2', name: 'Ben', date_hired: '2020-01-01', employee_type: 'supervisor' };
const jan = { id: 'g3', employee_no: 'G-3', name: 'Janet', date_hired: '2020-01-01', employee_type: 'janitor' };

test('the basic rate: the post\'s own, else its client\'s, else its region\'s minimum wage (the daily wage ÷ 8)', () => {
  const book = rateBook(gateRate, { wages, regionOf: (p) => p.wage_region_id ?? areas.find((a) => a.id === p.area_id)?.wage_region_id ?? null });
  assert.equal(book.on(gate, '2026-06-01'), 100, 'the post has its own rate');
  assert.equal(book.source(gate, '2026-06-01'), 'post');
  assert.equal(book.on(lobby, '2026-06-01'), 70, 'no rate of its own: Region I\'s ₱560 a day ÷ 8');
  assert.equal(book.source(lobby, '2026-06-01'), 'minimum_wage');
  assert.equal(book.on(gate, '2026-06-01', 'minimum_wage'), 70, 'a type paid the minimum wage gets it whatever the post\'s rate');
  assert.equal(book.on({ ...lobby, wage_region_id: 'car' }, '2026-06-01'), 65, 'a post in another region than its area\'s');
  assert.deepEqual(book.split(lobby, '2026-11-01', '2026-11-15'), [{ from: '2026-11-01', to: '2026-11-09', rate: 70 }, { from: '2026-11-10', to: '2026-11-15', rate: 75 }], 'a new wage order mid-cutoff');
  assert.equal(book.on({ ...lobby, area_id: null }, '2026-06-01'), null, 'no region, no rate');
  const [noRegion] = computePay([{ employee_no: 'G-1', post: 'Lobby', site_id: 'p-lobby', from: '2026-06-01', to: '2026-06-15', days: 10, duty_hours: 8, shift_start: '08:00' }], [guard], [{ ...lobby, area_id: null }], [premiumRule()], [], ctx());
  assert.match(noRegion.problems[0], /Lobby has no hourly rate on 2026-06-01, and no minimum wage for its region to fall back on/);
});

test('the kind of day a duty falls on: holidays for every area or the areas named, and the rest day', () => {
  const book = holidayBook([
    { day: '2026-11-30', name: 'Bonifacio Day', kind: 'regular', area_ids: [] },
    { day: '2026-11-01', name: 'All Saints\' Day', kind: 'special', area_ids: [] },
    { day: '2026-10-29', name: 'La Union founding day', kind: 'special', area_ids: ['lu'] },
    { day: '2026-12-08', name: 'Immaculate Conception', kind: 'special', area_ids: [] },
    { day: '2026-12-08', name: 'Both on one day', kind: 'regular', area_ids: [] },
  ]);
  assert.equal(dayKind('2026-11-30', 'lu', null, book), 'holiday', 'a regular holiday, a Monday');
  assert.equal(dayKind('2026-11-30', 'lu', 1, book), 'holiday_rest', 'on the guard\'s Monday rest day');
  assert.equal(dayKind('2026-11-01', 'lu', 0, book), 'special_rest', 'a special day on a Sunday rest day');
  assert.equal(dayKind('2026-10-29', 'lu', null, book), 'special', 'La Union\'s own holiday in La Union');
  assert.equal(dayKind('2026-10-29', 'bg', null, book), 'ordinary', 'and not in Baguio');
  assert.equal(dayKind('2026-12-08', 'bg', null, book), 'holiday', 'a regular holiday comes before a special day');
  assert.equal(dayKind('2026-11-08', 'bg', 0, book), 'rest', 'a Sunday rest day');
  assert.equal(dayKind('2026-11-09', 'bg', 0, book), 'ordinary');
});

test('premiums at the Labor Code\'s rates: what a 12-hour duty earns on top of basic and overtime pay', () => {
  // ₱100 an hour, 8 regular hours and 4 of overtime (the overtime line pays them at 125%)
  const one = (k) => premiums(100, 8, 12, { [k]: 1 });
  assert.equal(one('holiday').holiday, 1340, 'regular holiday: 8 × 100% more + 4 × (260% − 125%)');
  assert.equal(800 + 500 + 1340, 100 * (2 * 8 + 2.6 * 4), 'so the duty pays 200% for 8 hours and 260% for overtime');
  assert.equal(one('rest').rest, 416, 'rest day: 8 × 30% + 4 × (169% − 125%)');
  assert.equal(one('special').holiday, 416, 'special day: as a rest day');
  assert.equal(one('holiday_rest').holiday, 2132, 'regular holiday on a rest day: 260% and 338%');
  assert.equal(Math.round(one('special_rest').holiday * 100) / 100, 680, 'special day on a rest day: 150% and 195%');
  assert.deepEqual(premiums(100, 8, 8, { holiday: 2, rest: 1 }), { holiday: 1600, rest: 240 }, 'an 8-hour duty has no overtime');
  const area = { ...LABOR_CODE, holiday: 250, holiday_ot: 325 };
  assert.equal(premiums(100, 8, 12, { holiday: 1 }, area).holiday, 100 * (1.5 * 8 + 2 * 4), 'a table of an area\'s own');
});

test('the attendance sheet from time in and out counts the duties on rest days and holidays', () => {
  const holidays = [{ day: '2026-11-01', name: 'All Saints\' Day', kind: 'special', area_ids: [] }, { day: '2026-11-30', name: 'Bonifacio Day', kind: 'regular', area_ids: [] }];
  const sched = scheduleSheet({ start: '2026-11-01', end: '2026-11-30' }, [guard], [{ employee_id: 'g1', site_id: 'p-gate', start_date: '2026-01-01', end_date: null, duty_hours: 12, shift_start: '06:00', rest_day: 0 }], [gate], [premiumRule()]);
  assert.equal(sched[0].rest_day, 0);
  const { rows } = sheetFromDuties(sched, [{ employee_no: 'G-1', site_id: 'p-gate', dates: ['2026-11-01', '2026-11-02', '2026-11-08', '2026-11-15', '2026-11-30'] }], [], { holidays, posts: [gate] });
  assert.deepEqual([rows[0].days, rows[0].rest_days, rows[0].special_days, rows[0].special_rest_days, rows[0].holiday_days, rows[0].holiday_rest_days], [5, 2, 0, 1, 1, 0], 'Nov 1 a special day on a Sunday; Nov 8 and 15 Sundays; Nov 30 Bonifacio Day');
  assert.deepEqual(SHEET_COLUMNS.slice(-5), ['rest_days', 'special_days', 'special_rest_days', 'holiday_days', 'holiday_rest_days'], 'the new columns come after the old ones');
  const back = readSheet([{ employee_no: 'G-1', post: 'Gate', days: '13', RD: '2', RH: '1' }, { employee_no: 'G-1', post: 'Gate', days: '3', rest_days: '2', holiday_days: '2' }, { employee_no: 'G-1', post: 'Gate', days: '3', rest_days: '-1' }], { start: '2026-11-01', end: '2026-11-15' });
  assert.deepEqual([back.rows[0].rest_days, back.rows[0].holiday_days, back.rows[0].special_days], [2, 1, 0]);
  assert.match(back.errors[0].message, /4 duties on rest days and holidays are more than the 3 duties/);
  assert.match(back.errors[1].message, /must be numbers of 0 or more/);
});

test('a cutoff with a holiday and rest days: premiums at the area\'s table, allowances by employee type', () => {
  const row = { employee_no: 'G-2', post: 'Gate', site_id: 'p-gate', from: '2026-11-16', to: '2026-11-30', days: 13, duty_hours: 12, shift_start: '18:00', rest_days: 2, holiday_days: 1 };
  const [pay] = computePay([row], [boss], [gate], [premiumRule()], gateRate, ctx());
  assert.deepEqual(pay.problems, []);
  assert.deepEqual(pay.lines.map((l) => [l.code, l.amount]), [['basic', 10400], ['overtime', 6500], ['night_diff', 1040], ['holiday', 1340], ['rest_day', 832], ['sup', 650]]);
  assert.equal(thirteenthBasic(pay.lines), 10400, 'premiums and allowances are not basic pay');
  assert.equal(pay.holiday_days, 1);
  assert.equal(pay.rest_days, 2);
  const out = toPayrollRow(pay);
  assert.equal(out.holiday_pay, 1340, 'the holiday line fills the payslip\'s holiday column');
  assert.equal(out['earning: Rest day premium'], 832);
  assert.equal(out['earning: Supervisory allowance (SUP)'], 650);
  assert.match(out.remarks, /Gate: 13 duties of 12 hours \(1 on a holiday, 2 on rest days\) at ₱100\.00 an hour/);
  // the same duties where the area has its own table: holiday 250%, overtime on it 325%
  const own = ctx({ premiums: [{ ...LABOR_CODE, is_default: true, area_ids: [] }, { ...LABOR_CODE, id: 't2', name: 'La Union contract', is_default: false, area_ids: ['lu'], holiday: 250, holiday_ot: 325 }] });
  const [pay2] = computePay([row], [boss], [gate], [premiumRule()], gateRate, own);
  assert.equal(pay2.lines.find((l) => l.code === 'holiday').amount, 2000);
  // night differential and overtime follow the settings and the table
  const [pay3] = computePay([row], [boss], [gate], [premiumRule()], gateRate, ctx({ settings: { night_diff_pct: 20, thirteenth_cutoff_month: null }, premiums: [{ ...LABOR_CODE, is_default: true, overtime: 130 }] }));
  assert.deepEqual([pay3.lines.find((l) => l.code === 'night_diff').amount, pay3.lines.find((l) => l.code === 'overtime').amount], [2080, 6760]);
});

test('a janitor: the region\'s minimum wage at any post, and the supply allowance once a cutoff', () => {
  const row = { employee_no: 'G-3', post: 'Gate', site_id: 'p-gate', from: '2026-06-01', to: '2026-06-15', days: 12, duty_hours: 8, shift_start: '08:00' };
  const [pay] = computePay([row], [jan], [gate], [premiumRule()], gateRate, ctx());
  assert.deepEqual(pay.lines.filter((l) => l.amount).map((l) => [l.code, l.amount]), [['basic', 6720], ['supply_allowance', 300]], '12 duties × ₱560, not the guards\' ₱100 an hour');
  assert.match(toPayrollRow(pay).remarks, /at ₱70\.00 an hour/);
  const [idle] = computePay([{ ...row, days: 0 }], [jan], [gate], [premiumRule()], gateRate, ctx());
  assert.equal(idle.lines.find((l) => l.code === 'supply_allowance'), undefined, 'no duty in the cutoff, no allowance');
  const [noTypes] = computePay([row], [jan], [gate], [premiumRule()], gateRate, ctx({ types: [] }));
  assert.equal(noTypes.lines[0].amount, 9600, 'without the types it is paid as a guard at the post\'s rate');
});

test('the 13th month in each cutoff from October: a twelfth of its basic pay, and nothing before', () => {
  const s = ctx({ settings: { night_diff_pct: 10, thirteenth_cutoff_month: 10 } });
  const on = (from, to, days) => computePay([{ employee_no: 'G-1', post: 'Gate', site_id: 'p-gate', from, to, days, leave_days: 1, duty_hours: 12, shift_start: '06:00' }], [guard], [gate], [premiumRule()], gateRate, s)[0];
  const sep = on('2026-09-16', '2026-09-30', 12);
  assert.equal(sep.lines.find((l) => l.code === 'thirteenth_month'), undefined, 'September is in the payout');
  const oct = on('2026-10-01', '2026-10-15', 12);
  assert.equal(oct.lines.find((l) => l.code === 'thirteenth_month').amount, 866.67, '(12 duties × ₱800 + 1 day of leave × ₱800) ÷ 12');
  assert.equal(oct.lines.find((l) => l.code === 'thirteenth_month').thirteenth, false, 'not basic pay itself');
  const out = toPayrollRow(oct);
  assert.equal(out['earning: 13th month pay'], 866.67);
  assert.equal(out.thirteenth_basic, 10400, 'what the 13th month counts is still on the payslip');
  assert.equal(out.posts_detail[0].thirteenth, 866.67, 'and each stretch says it was paid');
  // a cutoff across the 1st of October: only its October days pay their share
  const across = on('2026-09-26', '2026-10-10', 15);
  assert.deepEqual(across.pieces.map((p) => [p.from, p.to, p.days, p.thirteenth]), [['2026-09-26', '2026-09-30', 5, 0], ['2026-10-01', '2026-10-10', 10, 711.11]], '(10 duties × ₱800 + ⅔ of the day of leave × ₱800) ÷ 12: the leave is shared by days, as rate changes are');
  // across the new year: December pays, January is in next year's payout
  const nye = on('2026-12-26', '2027-01-10', 16);
  assert.deepEqual(nye.pieces.map((p) => [p.from, p.thirteenth > 0]), [['2026-12-26', true], ['2027-01-01', false]]);
  assert.deepEqual(thirteenthCuts('2026-12-26', '2027-01-10', 10).filter((d) => d > '2026-12-26' && d <= '2027-01-10'), ['2027-01-01']);
  assert.deepEqual(cutPieces([{ from: '2026-09-26', to: '2026-10-10', rate: 1 }], ['2026-10-01']), [{ from: '2026-09-26', to: '2026-09-30', rate: 1 }, { from: '2026-10-01', to: '2026-10-10', rate: 1 }]);
  // set to January, every cutoff pays its own: the new year is one cut, not two
  const jan = computePay([{ employee_no: 'G-1', post: 'Gate', site_id: 'p-gate', from: '2026-12-26', to: '2027-01-10', days: 16, duty_hours: 12, shift_start: '06:00' }], [guard], [gate], [premiumRule()], gateRate, ctx({ settings: { night_diff_pct: 10, thirteenth_cutoff_month: 1 } }))[0];
  assert.deepEqual(jan.pieces.map((p) => [p.from, p.to, p.thirteenth > 0]), [['2026-12-26', '2026-12-31', true], ['2027-01-01', '2027-01-10', true]]);
});

test('13th month with cutoffs paying theirs from October: the payout is January to September (the DEMO-0001 example)', () => {
  const halves = [];
  for (let m = 1; m <= 11; m++) {
    const mm = String(m).padStart(2, '0');
    halves.push({ from: `2026-${mm}-01`, to: `2026-${mm}-15` }, { from: `2026-${mm}-16`, to: new Date(Date.UTC(2026, m, 0)).toISOString().slice(0, 10) });
  }
  // ₱100 an hour January to March, ₱90 April to October, ₱150 from November: October and November
  // paid their own 13th month with each cutoff (₱1,560 and ₱2,600)
  const released = {
    cutoffs: halves, payout: { from: '2026-01-01', to: '2026-09-30' },
    rows: [
      { employee_id: 'e1', site_id: 'a1', post: 'Area1', from: '2026-01-01', to: '2026-03-31', basic: 62400, cutoffs: 6 },
      { employee_id: 'e1', site_id: 'a2', post: 'Area2', from: '2026-04-01', to: '2026-09-30', basic: 112320, cutoffs: 12 },
    ],
    paid: [{ employee_id: 'e1', amount: 4160, basic: 49920, cutoffs: 4, from: '2026-10-01', to: '2026-11-30' }],
  };
  const [row] = thirteenthFromPayroll(2026, released, [juan], history, posts, [rule()], rates);
  assert.deepEqual(row.pieces.map((p) => [p.kind, p.post, p.from, p.to, p.share]), [
    ['released', 'Area1', '2026-01-01', '2026-03-31', 5200],
    ['released', 'Area2', '2026-04-01', '2026-09-30', 9360],
    ['in_cutoff', IN_CUTOFF_POST, '2026-10-01', '2026-11-30', 4160],
  ]);
  assert.deepEqual([row.amount, row.released, row.projected, row.in_cutoffs], [14560, 14560, 0, 4160], 'the payout: January to September; December will pay its own ₱2,600');
  assert.equal(row.amount + row.in_cutoffs + 2600, 21320, 'the year still comes to ₱21,320');
  // early in the year: only the payout's months are projected, not October to December
  const [early] = thirteenthFromPayroll(2026, { cutoffs: halves.slice(0, 4), payout: { from: '2026-01-01', to: '2026-09-30' }, rows: [] }, [juan], history, posts, [rule()], rates);
  assert.deepEqual(early.pieces.map((p) => [p.kind, p.from, p.to]), [['projected', '2026-03-01', '2026-03-31'], ['projected', '2026-04-01', '2026-09-30']]);
  // a cutoff published before the change (October, no 13th month line) stays in the payout: in the rows
  assert.deepEqual(uncovered(2026, halves.slice(0, 2), '2026-09-30').at(-1), { from: '2026-02-01', to: '2026-09-30' });
});

test('the rule editor\'s example has a regular holiday and two rest days', () => {
  const s = sampleRun(premiumRule());
  assert.deepEqual(s.lines.map((l) => [l.code, l.amount]), [['basic', 10400], ['overtime', 6500], ['night_diff', 1040], ['holiday', 1340], ['rest_day', 832]]);
  assert.equal(s.vars.rest_days, 2);
});

test('a janitor\'s 13th month is projected at the region\'s minimum wage', () => {
  const [row] = thirteenthMonth(2026, [jan], [{ employee_id: 'g3', site_id: 'p-gate', start_date: '2026-01-01', end_date: null, duty_hours: 8, shift_start: '08:00' }], [gate], [premiumRule()], gateRate, [{ from: '2026-01-01', to: '2026-06-30' }], ctx());
  assert.equal(row.pieces[0].rate, 70);
  assert.equal(row.amount, 560 * 26 * 6 / 12, '₱560 × 26 days × 6 months ÷ 12');
});
