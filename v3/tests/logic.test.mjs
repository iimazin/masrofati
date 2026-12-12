// اختبارات منطق v3 — تعمل بـ node دون أسرار حقيقية
import assert from 'node:assert';
import crypto from 'node:crypto';
import {
  parseAmountToMinor, verifyInitData, validateEntryInput,
  computeSummary, dueRecurring, parseQuickAdd
} from '../api/index.js';

let passed = 0;
const t = (name, fn) => { fn(); passed++; console.log('ok -', name); };

// المبالغ
t('parseAmount EGP', () => assert.equal(parseAmountToMinor('50.25', 'EGP'), 5025));
t('parseAmount KWD 3 decimals', () => assert.equal(parseAmountToMinor('1.234', 'KWD'), 1234));
t('parseAmount JPY 0 decimals', () => assert.equal(parseAmountToMinor('500', 'JPY'), 500));
t('parseAmount rejects extra fraction', () =>
  assert.throws(() => parseAmountToMinor('1.234', 'EGP'), e => e.code === 'INVALID_AMOUNT'));
t('parseAmount rejects unknown currency', () =>
  assert.throws(() => parseAmountToMinor('10', 'XXX'), e => e.code === 'UNKNOWN_CURRENCY'));
t('parseAmount rejects zero/negative/text', () => {
  for (const bad of ['0', '-5', 'abc', '']) assert.throws(() => parseAmountToMinor(bad, 'EGP'));
});

// مصادقة initData
function makeInitData(user, token) {
  const params = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: 'test', user: JSON.stringify(user)
  });
  const check = [...params.entries()].sort(([a], [b]) => a < b ? -1 : 1)
    .map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  params.set('hash', crypto.createHmac('sha256', secret).update(check).digest('hex'));
  return params.toString();
}
t('verifyInitData accepts valid signature', () => {
  const user = verifyInitData(makeInitData({ id: 42, first_name: 'M' }, 'test-token'), 'test-token');
  assert.equal(user.id, 42);
});
t('verifyInitData rejects wrong token', () =>
  assert.equal(verifyInitData(makeInitData({ id: 42 }, 'test-token'), 'other-token'), null));
t('verifyInitData rejects tampered user', () => {
  const good = makeInitData({ id: 42 }, 'test-token');
  const bad = good.replace(encodeURIComponent('"id":42'), encodeURIComponent('"id":99'));
  assert.equal(verifyInitData(bad, 'test-token'), null);
});
t('verifyInitData rejects empty', () => assert.equal(verifyInitData('', 'x'), null));

// التحقق من القيد والعزل التطبيقي
t('wallet required', () =>
  assert.throws(() => validateEntryInput({ amount: '10', item: 'قهوة' }, 'EGP'),
    e => e.code === 'WALLET_REQUIRED'));
t('external payer needs payer name, no wallet', () => {
  assert.throws(() => validateEntryInput({ amount: '10', externalPayer: true }, 'EGP'),
    e => e.code === 'PAYER_REQUIRED');
  const row = validateEntryInput({ amount: '10', externalPayer: true, userName: 'أحمد', walletId: 'w1' }, 'EGP');
  assert.equal(row.wallet_id, null);
  assert.equal(row.external_payer, true);
});
t('entry row amounts base currency', () => {
  const row = validateEntryInput({ amount: '25.50', walletId: 'w1', category: 'طعام وشراب', item: 'غداء' }, 'EGP');
  assert.equal(row.amount_minor, 2550);
  assert.equal(row.base_amount_minor, 2550);
});
t('foreign currency needs fx and converts', () => {
  assert.throws(() => validateEntryInput({ amount: '10', currency: 'USD', walletId: 'w1' }, 'EGP'),
    e => e.code === 'FX_REQUIRED');
  const row = validateEntryInput({ amount: '10', currency: 'USD', fxRate: 50, walletId: 'w1' }, 'EGP');
  assert.equal(row.base_amount_minor, 50000);
});

// الملخص وتوازن الأنواع
t('computeSummary balance with user split', () => {
  const entries = [
    { type: 'income', base_amount_minor: 100000, status: 'active' },
    { type: 'expense', category: 'طعام وشراب', base_amount_minor: 30000, status: 'active' },
    { type: 'expense', category: 'ترفيه', base_amount_minor: 10000, status: 'active' },
    { type: 'expense', category: 'الادخار والاستثمار', base_amount_minor: 20000, status: 'active' },
    { type: 'expense', category: 'ترفيه', base_amount_minor: 99999, status: 'deleted' }
  ];
  const groups = { 'طعام وشراب': 'احتياجات', 'ترفيه': 'رغبات', 'الادخار والاستثمار': 'ادخار' };
  const s = computeSummary(entries, groups, [60, 25, 15]);
  assert.equal(s.income, 100000);
  assert.equal(s.expenses, 60000);
  assert.equal(s.surplus, 40000);
  assert.deepEqual(s.balance.map(b => b.target), [60, 25, 15]);
  assert.equal(s.balance[0].pct, 50);
  assert.equal(s.savingsRate, 20);
});

// المتكرر المستحق
t('dueRecurring due/overdue/done/future', () => {
  const today = new Date(Date.UTC(2026, 11, 12));
  const rules = [
    { id: 'a', enabled: true, day_of_month: 12, start_date: '2026-01-01', last_run_ym: '2026-11' },
    { id: 'b', enabled: true, day_of_month: 1, start_date: '2026-01-01', last_run_ym: '2026-11' },
    { id: 'c', enabled: true, day_of_month: 1, start_date: '2026-01-01', last_run_ym: '2026-12' },
    { id: 'd', enabled: true, day_of_month: 20, start_date: '2026-01-01', last_run_ym: '2026-11' },
    { id: 'e', enabled: false, day_of_month: 1, start_date: '2026-01-01', last_run_ym: null },
    { id: 'f', enabled: true, day_of_month: 31, start_date: '2026-01-01', last_run_ym: '2026-11' }
  ];
  const due = dueRecurring(rules, today);
  assert.deepEqual(due.map(r => r.id), ['a', 'b']);
  assert.equal(due[1].overdue, true);
});
t('dueRecurring short month clamps day 31', () => {
  const feb28 = new Date(Date.UTC(2027, 1, 28));
  const due = dueRecurring(
    [{ id: 'x', enabled: true, day_of_month: 31, start_date: '2026-01-01', last_run_ym: '2027-01' }], feb28);
  assert.equal(due.length, 1);
});

// الإضافة السريعة
t('parseQuickAdd', () => {
  assert.deepEqual(parseQuickAdd('50 قهوة'), { amount: '50', item: 'قهوة' });
  assert.deepEqual(parseQuickAdd('25,5 غداء عمل'), { amount: '25.5', item: 'غداء عمل' });
  assert.equal(parseQuickAdd('قهوة'), null);
  assert.equal(parseQuickAdd('/start'), null);
});

console.log(`\n${passed} tests passed`);

// المرحلة الثانية
import { verifyTelegramLogin, makeSession, verifySession, budgetAlertLevel,
  groupEntries, analysisByMonth, parseCsv, csvEscape, cairoParts } from '../api/index.js';
t('telegram login widget verify', () => {
  const data = { id: 7, first_name: 'M', auth_date: String(Math.floor(Date.now()/1000)) };
  const check = Object.entries(data).sort(([a],[b])=>a<b?-1:1).map(([k,v])=>`${k}=${v}`).join('\n');
  const secret = crypto.createHash('sha256').update('tok').digest();
  data.hash = crypto.createHmac('sha256', secret).update(check).digest('hex');
  assert.equal(verifyTelegramLogin(data, 'tok').id, 7);
  assert.equal(verifyTelegramLogin(data, 'wrong'), null);
});
t('session roundtrip and tamper', () => {
  const tok = makeSession({ id: 7, first_name: 'M' }, 'tok');
  assert.equal(verifySession(tok, 'tok').id, 7);
  assert.equal(verifySession(tok + 'x', 'tok'), null);
  assert.equal(verifySession(tok, 'wrong'), null);
});
t('budget alert levels', () => {
  assert.equal(budgetAlertLevel(500, 1000), 0);
  assert.equal(budgetAlertLevel(800, 1000), 80);
  assert.equal(budgetAlertLevel(1200, 1000), 100);
  assert.equal(budgetAlertLevel(10, 0), 0);
});
t('groupEntries by category', () => {
  const g = groupEntries([
    { type:'expense', category:'طعام', base_amount_minor:100, date:'2026-12-01' },
    { type:'expense', category:'طعام', base_amount_minor:50, date:'2026-12-02' },
    { type:'income', category:null, base_amount_minor:900, date:'2026-12-02' }
  ], 'category');
  assert.equal(g[0].key, 'طعام'); assert.equal(g[0].expenses, 150); assert.equal(g[0].count, 2);
});
t('analysisByMonth', () => {
  const m = analysisByMonth([
    { type:'income', base_amount_minor:1000, date:'2026-01-05' },
    { type:'expense', base_amount_minor:400, date:'2026-01-06' },
    { type:'expense', base_amount_minor:100, date:'2026-12-06' }
  ], '2026');
  assert.equal(m.length, 12); assert.equal(m[0].surplus, 600); assert.equal(m[11].expenses, 100);
});
t('parseCsv quoted and bom', () => {
  const rows = parseCsv('\uFEFFdate,item,amount\n2026-12-01,"قهوة, كبيرة",50\n2026-12-02,غداء,25');
  assert.equal(rows.length, 2); assert.equal(rows[0].item, 'قهوة, كبيرة');
  assert.equal(csvEscape('a"b'), '"a""b"');
});
t('cairoParts shape', () => {
  const p = cairoParts(new Date('2026-12-12T10:00:00Z'));
  assert.equal(p.date, '2026-12-12'); assert.equal(p.month, '2026-12');
  assert.ok(p.hour >= 11 && p.hour <= 13);
});
console.log(`phase2 total ${passed} tests passed`);

// نظام الأرقام وعرض العملة (من واجهة public/index.html)
import { readFileSync } from 'node:fs';
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const helperSrc = html.slice(html.indexOf('const EXP'), html.indexOf('// تطبيق نظام الأرقام'));
const prefsStore = {};
const makeHelpers = new Function('localStorage', 'D', helperSrc +
  '; return {convertDigits, normalizeDigits, currencyLabel, money, moneyPair, amountOnly};');
const helpersFor = (appearance, base='EGP') => makeHelpers(
  { getItem: () => JSON.stringify(appearance) }, { household: { base_currency: base } });
t('digits western default no eastern leak', () => {
  const h = helpersFor({});
  assert.equal(h.money(239700, 'EGP'), '<bdi class="money">2,397.00 EGP</bdi>');
  assert.equal(h.convertDigits('2026-12-12 · 89% · 50/30/20', 'western'), '2026-12-12 · 89% · 50/30/20');
});
t('digits eastern everywhere', () => {
  const h = helpersFor({ digits: 'eastern' });
  assert.equal(h.convertDigits('2026-12-12 · 89% · 50/30/20', 'eastern'), '٢٠٢٦-١٢-١٢ · ٨٩% · ٥٠/٣٠/٢٠');
  assert.ok(!/[0-9]/.test(h.money(886300, 'EGP')));
});
t('normalize eastern input for server', () => {
  const h = helpersFor({ digits: 'eastern' });
  assert.equal(h.normalizeDigits('٥٠٫٢٥'), '50.25');
  assert.equal(h.normalizeDigits('١٬٢٣٤'), '1234');
});
t('currency arabic short per currency, pound labels only for EGP', () => {
  const h = helpersFor({ currencyDisplay: 'arabic-short' });
  assert.equal(h.currencyLabel('EGP'), 'ج');
  assert.equal(h.currencyLabel('SAR'), 'ر.س');
  assert.equal(h.currencyLabel('KWD'), 'د.ك');
  assert.equal(h.currencyLabel('USD'), '$');
  assert.equal(h.currencyLabel('XXX'), 'XXX');
});
t('currency arabic name per currency', () => {
  const h = helpersFor({ currencyDisplay: 'arabic-name' });
  assert.equal(h.currencyLabel('EGP'), 'جنيه مصري');
  assert.equal(h.currencyLabel('SAR'), 'ريال سعودي');
  assert.equal(h.currencyLabel('GBP'), 'جنيه إسترليني');
});
t('currency custom applies to base only', () => {
  const h = helpersFor({ currencyDisplay: 'custom', currencyCustom: 'جنيه' });
  assert.equal(h.currencyLabel('EGP'), 'جنيه');
  assert.equal(h.currencyLabel('SAR'), 'SAR');
});
t('settings controls present', () => {
  for (const id of ['digitsSel', 'currencyDisplaySel', 'currencyCustom'])
    assert.ok(html.includes(`id="${id}"`), id);
});
t('settings collapsible sections regrouped, nothing dropped', () => {
  for (const id of ['account','appearance','family','money','planning','messages','data'])
    assert.ok(html.includes(`'${id}'`), id);
  for (const card of ['prefs','appearance','household','people','members','wallets',
    'transfers','rates','budgets','recurring','categories','notify','data','activity','help'])
    assert.ok(html.includes(`data-settings-card="${card}"`), card);
  assert.ok(html.includes('masrofati-settings-section'));
  assert.ok(html.includes('filterSettings'));
  assert.ok(!html.includes('<details class="card"><summary>التحويل'));
});
t('digits option labels exempt from global conversion', () => {
  assert.ok(html.includes('id="digitsSel" data-keep-digits'));
  assert.ok(html.includes("closest('[data-keep-digits]')"));
  assert.ok(html.includes('مشرقية ٠١٢٣٤٥٦٧٨٩'));
});
t('savings pair single currency mark, bidi isolated', () => {
  const h = helpersFor({});
  assert.equal(h.moneyPair(0, 150000, 'EGP'), '<bdi class="money">0.00 / 1,500.00 EGP</bdi>');
  assert.equal((h.moneyPair(0, 150000, 'EGP').match(/EGP/g)||[]).length, 1);
  assert.ok(html.includes('moneyPair(saved, goal)'));
  assert.ok(html.includes('.money{unicode-bidi:isolate;white-space:nowrap}'));
});
console.log(`digits/currency total ${passed} tests passed`);
