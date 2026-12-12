// مصروفاتي v3 — خادم Hono على Vercel (نموذج مِحور)
// مصادقة initData تيليجرام، عزل صارم بالأسرة من الجلسة، Supabase بمفتاح الخدمة.
import crypto from 'node:crypto';
import { Hono } from 'hono';
import { createClient } from '@supabase/supabase-js';

export const config = { runtime: 'nodejs' };

export const GROUPS = ['احتياجات', 'رغبات', 'ادخار'];
export const DEFAULT_SPLIT = [50, 30, 20];
export const MINOR_EXPONENTS = {
  EGP: 2, SAR: 2, AED: 2, KWD: 3, QAR: 2, BHD: 3, OMR: 3, JOD: 3,
  USD: 2, EUR: 2, GBP: 2, TRY: 2, JPY: 0, CNY: 2, INR: 2, PKR: 2,
  CAD: 2, AUD: 2, CHF: 2, SEK: 2
};
export const DEFAULT_CATEGORIES = [
  ['طعام وشراب', 'احتياجات'], ['سكن وفواتير', 'احتياجات'], ['مواصلات', 'احتياجات'],
  ['صحة', 'احتياجات'], ['تعليم', 'احتياجات'], ['تسوق', 'رغبات'],
  ['ترفيه', 'رغبات'], ['هدايا وصدقات', 'رغبات'], ['الادخار والاستثمار', 'ادخار'],
  ['أخرى', 'رغبات']
];

// ---------- أدوات نقية (تُختبر محليًا) ----------
export function parseAmountToMinor(text, currency) {
  const exp = MINOR_EXPONENTS[currency];
  if (exp === undefined) throw { code: 'UNKNOWN_CURRENCY', message: 'عملة غير معروفة' };
  const s = String(text == null ? '' : text).trim().replace(/,/g, '.');
  if (!/^\d+(\.\d+)?$/.test(s)) throw { code: 'INVALID_AMOUNT', message: 'مبلغ غير صالح' };
  const [whole, frac = ''] = s.split('.');
  if (frac.length > exp) throw { code: 'INVALID_AMOUNT', message: 'كسور أكثر مما تقبله العملة' };
  const minor = Number(whole) * 10 ** exp + Number((frac + '0'.repeat(exp)).slice(0, exp) || 0);
  if (!Number.isSafeInteger(minor) || minor <= 0) throw { code: 'INVALID_AMOUNT', message: 'مبلغ غير صالح' };
  return minor;
}

export function verifyInitData(initData, botToken, maxAgeSec = 86400) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const checkString = [...params.entries()].sort(([a], [b]) => a < b ? -1 : 1)
    .map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const calc = crypto.createHmac('sha256', secret).update(checkString).digest('hex');
  const a = Buffer.from(calc), b = Buffer.from(hash);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const authDate = Number(params.get('auth_date') || 0);
  if (maxAgeSec && Math.abs(Date.now() / 1000 - authDate) > maxAgeSec) return null;
  try { return JSON.parse(params.get('user') || 'null'); } catch { return null; }
}

export function validateEntryInput(input, baseCurrency) {
  const type = input.type === 'income' ? 'income' : 'expense';
  const currency = String(input.currency || baseCurrency).toUpperCase();
  const amountMinor = input.amountMinor != null
    ? Number(input.amountMinor)
    : parseAmountToMinor(input.amount, currency);
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0)
    throw { code: 'INVALID_AMOUNT', message: 'مبلغ غير صالح' };
  const externalPayer = Boolean(input.externalPayer) && type === 'expense';
  const walletId = externalPayer ? null : (input.walletId || null);
  if (!externalPayer && !walletId)
    throw { code: 'WALLET_REQUIRED', message: 'المحفظة إلزامية لكل قيد' };
  if (externalPayer && !String(input.userName || '').trim())
    throw { code: 'PAYER_REQUIRED', message: 'اسم الدافع إلزامي في «على حساب الغير»' };
  const date = String(input.date || new Date().toISOString().slice(0, 10));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw { code: 'INVALID_DATE', message: 'تاريخ غير صالح' };
  const fxRate = currency === baseCurrency ? 1 : Number(input.fxRate || 0);
  if (!(fxRate > 0)) throw { code: 'FX_REQUIRED', message: 'سعر الصرف مطلوب لعملة غير الأساس' };
  const baseAmountMinor = Math.round(amountMinor * fxRate *
    10 ** (MINOR_EXPONENTS[baseCurrency] - MINOR_EXPONENTS[currency]));
  return {
    type, currency, amount_minor: amountMinor, base_amount_minor: baseAmountMinor,
    fx_rate: fxRate, date,
    category: type === 'expense' ? String(input.category || 'أخرى').trim() : null,
    item: type === 'expense' ? String(input.item || '').trim() : null,
    source: type === 'income' ? String(input.source || '').trim() : null,
    person_id: input.personId || null,
    user_name: String(input.userName || '').trim() || null,
    wallet_id: walletId, external_payer: externalPayer,
    notes: String(input.notes || '').trim() || null,
    client_id: input.clientId ? String(input.clientId) : null
  };
}

export function computeSummary(entries, categoryGroups, split = DEFAULT_SPLIT) {
  let income = 0, expenses = 0;
  const byGroup = { 'احتياجات': 0, 'رغبات': 0, 'ادخار': 0 };
  const byCategory = {};
  for (const e of entries) {
    if (e.status && e.status !== 'active') continue;
    const amt = Number(e.base_amount_minor);
    if (e.type === 'income') income += amt;
    else {
      expenses += amt;
      const g = categoryGroups[e.category] || 'رغبات';
      byGroup[g] = (byGroup[g] || 0) + amt;
      byCategory[e.category] = (byCategory[e.category] || 0) + amt;
    }
  }
  const pct = (v) => expenses ? Math.round(v / expenses * 1000) / 10 : 0;
  return {
    income, expenses, surplus: income - expenses, byCategory,
    balance: GROUPS.map((g, i) => ({ group: g, amount: byGroup[g] || 0, pct: pct(byGroup[g] || 0), target: split[i] })),
    savingsRate: income ? Math.round((byGroup['ادخار'] || 0) / income * 1000) / 10 : null
  };
}

export function dueRecurring(rules, today = new Date()) {
  const ym = today.toISOString().slice(0, 7);
  const day = today.getUTCDate();
  const dim = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0)).getUTCDate();
  return rules.filter(r => r.enabled !== false && r.last_run_ym !== ym &&
    String(r.start_date).slice(0, 7) <= ym && Math.min(r.day_of_month, dim) <= day)
    .map(r => ({ ...r, dueMonth: ym, overdue: Math.min(r.day_of_month, dim) < day }));
}

export function parseQuickAdd(text) {
  const m = String(text || '').trim().match(/^([\d]+(?:[.,]\d+)?)\s+(.+)$/);
  if (!m) return null;
  return { amount: m[1].replace(',', '.'), item: m[2].trim() };
}

// ---------- قاعدة البيانات ----------
let db = null;
function supabase() {
  if (!db) db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } });
  return db;
}
async function q(promise) {
  const { data, error } = await promise;
  if (error) throw { code: 'DB_ERROR', message: error.message };
  return data;
}
async function audit(householdId, telegramId, action, ref, amountMinor) {
  try {
    await supabase().from('audit_log').insert(
      { household_id: householdId, telegram_id: telegramId, action, ref, amount_minor: amountMinor || null });
  } catch { /* التدقيق لا يعطل العملية */ }
}

async function ensureHousehold(user) {
  const s = supabase();
  const name = [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || 'مستخدم';
  await q(s.from('users').upsert({ telegram_id: user.id, name, username: user.username || null }));
  const memberships = await q(s.from('members').select('*').eq('telegram_id', user.id));
  if (memberships.length) return memberships[0];
  const household = await q(s.from('households')
    .insert({ name: 'أسرة ' + name }).select().single());
  const member = await q(s.from('members')
    .insert({ household_id: household.id, telegram_id: user.id, role: 'owner' }).select().single());
  await q(s.from('categories').insert(
    DEFAULT_CATEGORIES.map(([n, g]) => ({ household_id: household.id, name: n, grp: g }))));
  await audit(household.id, user.id, 'household_created', household.id);
  return member;
}

// ---------- التطبيق ----------
const app = new Hono().basePath('/api');

app.get('/health', (c) => c.json({
  ok: true, app: 'masrofati-v3',
  supabaseConfigured: Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY),
  botConfigured: Boolean(process.env.BOT_TOKEN)
}));

app.use('*', async (c, next) => {
  if (c.req.path === '/api/health' || c.req.path === '/api/bot' || c.req.path === '/api/setup-webhook') return next();
  const user = verifyInitData(c.req.header('x-telegram-init-data'), process.env.BOT_TOKEN);
  if (!user) return c.json({ ok: false, code: 'UNAUTHORIZED', message: 'افتح التطبيق من تليجرام' }, 401);
  const member = await ensureHousehold(user);
  c.set('user', user);
  c.set('householdId', member.household_id);
  c.set('role', member.role);
  await next();
});

app.onError((err, c) => c.json(
  { ok: false, code: err.code || 'ERROR', message: err.message || 'حدث خطأ' },
  err.code === 'WALLET_REQUIRED' || err.code === 'INVALID_AMOUNT' ? 400 : 500));

const hid = (c) => c.get('householdId');
async function householdRow(c) {
  return q(supabase().from('households').select('*').eq('id', hid(c)).single());
}

app.post('/bootstrap', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const month = /^\d{4}-\d{2}$/.test(body.month || '') ? body.month : new Date().toISOString().slice(0, 7);
  const s = supabase(), h = hid(c);
  const [household, people, wallets, categories, entries, budgets, recurring, prefs] = await Promise.all([
    householdRow(c),
    q(s.from('people').select('*').eq('household_id', h).order('created_at')),
    q(s.from('wallets').select('*').eq('household_id', h).order('created_at')),
    q(s.from('categories').select('*').eq('household_id', h).order('name')),
    q(s.from('entries').select('*').eq('household_id', h).eq('status', 'active')
      .gte('date', month + '-01').lt('date', nextMonth(month) + '-01').order('date', { ascending: false })),
    q(s.from('budgets').select('*').eq('household_id', h).eq('month', month)),
    q(s.from('recurring_rules').select('*').eq('household_id', h).order('day_of_month')),
    q(s.from('user_prefs').select('*').eq('household_id', h).eq('telegram_id', c.get('user').id).maybeSingle())
  ]);
  const groups = Object.fromEntries(categories.map(x => [x.name, x.grp]));
  const split = (prefs && prefs.split) || household.split || DEFAULT_SPLIT;
  const walletBalances = {};
  const all = await q(s.from('entries').select('wallet_id,type,base_amount_minor')
    .eq('household_id', h).eq('status', 'active').not('wallet_id', 'is', null));
  for (const w of wallets) walletBalances[w.id] = Number(w.opening_minor);
  for (const e of all) if (walletBalances[e.wallet_id] !== undefined)
    walletBalances[e.wallet_id] += e.type === 'income' ? Number(e.base_amount_minor) : -Number(e.base_amount_minor);
  const topMap = {};
  for (const e of entries) if (e.type === 'expense' && e.item) {
    const t = topMap[e.item] || (topMap[e.item] = { item: e.item, category: e.category, count: 0, amountMinor: e.amount_minor, currency: e.currency });
    t.count++;
  }
  return c.json({
    ok: true, month, household, role: c.get('role'), people, wallets, walletBalances,
    categories, entries, budgets, recurring, prefs: prefs || null,
    dueRecurring: dueRecurring(recurring),
    topItems: Object.values(topMap).sort((a, b) => b.count - a.count).slice(0, 8),
    summary: computeSummary(entries, groups, split), split
  });
});
function nextMonth(month) {
  const [y, m] = month.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

// القيود
app.post('/entries', async (c) => {
  const household = await householdRow(c);
  const input = await c.req.json();
  const prefs = await q(supabase().from('user_prefs').select('*')
    .eq('household_id', hid(c)).eq('telegram_id', c.get('user').id).maybeSingle());
  if (!input.walletId && !input.externalPayer && prefs) input.walletId = prefs.default_wallet_id;
  if (!input.personId && prefs) input.personId = prefs.default_person_id;
  const row = validateEntryInput(input, household.base_currency);
  await assertOwned(c, row);
  const entry = await q(supabase().from('entries')
    .insert({ ...row, household_id: hid(c), created_by: c.get('user').id }).select().single());
  await audit(hid(c), c.get('user').id, 'entry_add', entry.id, entry.base_amount_minor);
  return c.json({ ok: true, entry });
});
async function assertOwned(c, row) {
  const s = supabase();
  if (row.wallet_id) {
    const w = await q(s.from('wallets').select('id').eq('id', row.wallet_id).eq('household_id', hid(c)).maybeSingle());
    if (!w) throw { code: 'WALLET_NOT_FOUND', message: 'المحفظة غير موجودة في أسرتك' };
  }
  if (row.person_id) {
    const p = await q(s.from('people').select('id').eq('id', row.person_id).eq('household_id', hid(c)).maybeSingle());
    if (!p) throw { code: 'PERSON_NOT_FOUND', message: 'الاسم غير موجود في أسرتك' };
  }
}
app.put('/entries/:id', async (c) => {
  const household = await householdRow(c);
  const row = validateEntryInput(await c.req.json(), household.base_currency);
  await assertOwned(c, row);
  const entry = await q(supabase().from('entries').update(row)
    .eq('id', c.req.param('id')).eq('household_id', hid(c)).select().single());
  await audit(hid(c), c.get('user').id, 'entry_edit', entry.id, entry.base_amount_minor);
  return c.json({ ok: true, entry });
});
app.delete('/entries/:id', async (c) => {
  const entry = await q(supabase().from('entries').update({ status: 'deleted' })
    .eq('id', c.req.param('id')).eq('household_id', hid(c)).select().single());
  await audit(hid(c), c.get('user').id, 'entry_delete', entry.id, entry.base_amount_minor);
  return c.json({ ok: true });
});

// الأسماء والمحافظ
app.post('/people', async (c) => {
  const { name } = await c.req.json();
  if (!String(name || '').trim()) throw { code: 'NAME_REQUIRED', message: 'الاسم مطلوب' };
  const person = await q(supabase().from('people')
    .insert({ household_id: hid(c), name: String(name).trim() }).select().single());
  return c.json({ ok: true, person });
});
app.patch('/people/:id', async (c) => {
  const body = await c.req.json();
  const patch = {};
  if (body.name) patch.name = String(body.name).trim();
  if (body.active !== undefined) patch.active = Boolean(body.active);
  const person = await q(supabase().from('people').update(patch)
    .eq('id', c.req.param('id')).eq('household_id', hid(c)).select().single());
  return c.json({ ok: true, person });
});
app.post('/wallets', async (c) => {
  const household = await householdRow(c);
  const body = await c.req.json();
  if (!String(body.name || '').trim()) throw { code: 'NAME_REQUIRED', message: 'اسم المحفظة مطلوب' };
  const opening = body.opening ? parseAmountToMinor(body.opening, household.base_currency) : 0;
  const wallet = await q(supabase().from('wallets')
    .insert({ household_id: hid(c), name: String(body.name).trim(), opening_minor: opening }).select().single());
  return c.json({ ok: true, wallet });
});
app.patch('/wallets/:id', async (c) => {
  const household = await householdRow(c);
  const body = await c.req.json();
  const patch = {};
  if (body.name) patch.name = String(body.name).trim();
  if (body.active !== undefined) patch.active = Boolean(body.active);
  if (body.opening !== undefined)
    patch.opening_minor = body.opening ? parseAmountToMinor(body.opening, household.base_currency) : 0;
  const wallet = await q(supabase().from('wallets').update(patch)
    .eq('id', c.req.param('id')).eq('household_id', hid(c)).select().single());
  return c.json({ ok: true, wallet });
});

// الميزانيات
app.put('/budgets', async (c) => {
  const household = await householdRow(c);
  const body = await c.req.json();
  const amount = parseAmountToMinor(body.amount, household.base_currency);
  const budget = await q(supabase().from('budgets').upsert({
    household_id: hid(c), category: String(body.category).trim(),
    month: body.month, amount_minor: amount
  }).select().single());
  return c.json({ ok: true, budget });
});
app.delete('/budgets', async (c) => {
  await q(supabase().from('budgets').delete().eq('household_id', hid(c))
    .eq('category', c.req.query('category')).eq('month', c.req.query('month')));
  return c.json({ ok: true });
});

// المتكرر
app.post('/recurring', async (c) => {
  const household = await householdRow(c);
  const body = await c.req.json();
  const rule = await q(supabase().from('recurring_rules').insert({
    household_id: hid(c), category: String(body.category || 'أخرى').trim(),
    item: String(body.item || '').trim(),
    amount_minor: parseAmountToMinor(body.amount, body.currency || household.base_currency),
    currency: body.currency || household.base_currency,
    day_of_month: Math.min(31, Math.max(1, Number(body.dayOfMonth) || 1)),
    start_date: body.startDate || new Date().toISOString().slice(0, 10),
    notes: body.notes || null
  }).select().single());
  return c.json({ ok: true, rule });
});
app.patch('/recurring/:id', async (c) => {
  const body = await c.req.json();
  const patch = {};
  if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
  const rule = await q(supabase().from('recurring_rules').update(patch)
    .eq('id', c.req.param('id')).eq('household_id', hid(c)).select().single());
  return c.json({ ok: true, rule });
});
app.delete('/recurring/:id', async (c) => {
  await q(supabase().from('recurring_rules').delete()
    .eq('id', c.req.param('id')).eq('household_id', hid(c)));
  return c.json({ ok: true });
});
async function recurringRule(c) {
  const rule = await q(supabase().from('recurring_rules').select('*')
    .eq('id', c.req.param('id')).eq('household_id', hid(c)).maybeSingle());
  if (!rule) throw { code: 'NOT_FOUND', message: 'القاعدة غير موجودة' };
  return rule;
}
app.post('/recurring/:id/confirm', async (c) => {
  const household = await householdRow(c);
  const rule = await recurringRule(c);
  const body = await c.req.json().catch(() => ({}));
  const month = body.month || new Date().toISOString().slice(0, 7);
  const prefs = await q(supabase().from('user_prefs').select('*')
    .eq('household_id', hid(c)).eq('telegram_id', c.get('user').id).maybeSingle());
  const row = validateEntryInput({
    type: 'expense', category: rule.category, item: body.item || rule.item,
    amount: body.amount, amountMinor: body.amount ? undefined : Number(rule.amount_minor),
    currency: rule.currency, fxRate: body.fxRate,
    date: body.date || new Date().toISOString().slice(0, 10),
    walletId: body.walletId || (prefs && prefs.default_wallet_id),
    personId: body.personId || (prefs && prefs.default_person_id),
    clientId: `recurring:${rule.id}:${month}`
  }, household.base_currency);
  await assertOwned(c, row);
  const entry = await q(supabase().from('entries')
    .insert({ ...row, household_id: hid(c), created_by: c.get('user').id }).select().single());
  await q(supabase().from('recurring_rules').update({ last_run_ym: month }).eq('id', rule.id));
  await audit(hid(c), c.get('user').id, 'recurring_confirm', entry.id, entry.base_amount_minor);
  return c.json({ ok: true, entry });
});
app.post('/recurring/:id/skip', async (c) => {
  const rule = await recurringRule(c);
  const body = await c.req.json().catch(() => ({}));
  const month = body.month || new Date().toISOString().slice(0, 7);
  await q(supabase().from('recurring_rules').update({ last_run_ym: month }).eq('id', rule.id));
  await audit(hid(c), c.get('user').id, 'recurring_skip', rule.id);
  return c.json({ ok: true });
});

// التفضيلات والأسرة
app.put('/prefs', async (c) => {
  const body = await c.req.json();
  let split = null;
  if (Array.isArray(body.split)) {
    split = body.split.map(Number);
    if (split.length !== 3 || split.reduce((a, b) => a + b, 0) !== 100)
      throw { code: 'INVALID_SPLIT', message: 'مجموع التقسيمة يجب أن يكون 100' };
  }
  const prefs = await q(supabase().from('user_prefs').upsert({
    household_id: hid(c), telegram_id: c.get('user').id,
    default_person_id: body.defaultPersonId || null,
    default_wallet_id: body.defaultWalletId || null, split
  }).select().single());
  return c.json({ ok: true, prefs });
});
app.put('/household', async (c) => {
  if (c.get('role') !== 'owner') throw { code: 'OWNER_ONLY', message: 'للمالك فقط' };
  const body = await c.req.json();
  const patch = {};
  if (body.name) patch.name = String(body.name).trim();
  if (Array.isArray(body.split)) {
    const split = body.split.map(Number);
    if (split.length !== 3 || split.reduce((a, b) => a + b, 0) !== 100)
      throw { code: 'INVALID_SPLIT', message: 'مجموع التقسيمة يجب أن يكون 100' };
    patch.split = split;
  }
  if (body.savingsTarget !== undefined)
    patch.savings_target_minor = body.savingsTarget
      ? parseAmountToMinor(body.savingsTarget, (await householdRow(c)).base_currency) : null;
  if (body.savingsDeadline !== undefined) patch.savings_goal_deadline = body.savingsDeadline || null;
  const household = await q(supabase().from('households').update(patch)
    .eq('id', hid(c)).select().single());
  return c.json({ ok: true, household });
});

// ---------- بوت تيليجرام ----------
async function tg(method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
  });
  return res.json().catch(() => ({}));
}
app.post('/bot', async (c) => {
  const secret = process.env.WEBHOOK_SECRET;
  if (secret && c.req.header('x-telegram-bot-api-secret-token') !== secret)
    return c.json({ ok: false }, 403);
  const update = await c.req.json().catch(() => ({}));
  const msg = update.message;
  if (!msg || !msg.from) return c.json({ ok: true });
  const chatId = msg.chat.id;
  const appUrl = process.env.APP_URL || 'https://mymasrofat.vercel.app';
  const text = String(msg.text || '').trim();
  try {
    const member = await ensureHousehold(msg.from);
    if (text.startsWith('/start')) {
      await tg('sendMessage', {
        chat_id: chatId,
        text: 'أهلًا بك في مصروفاتي. افتح التطبيق من الزر، أو أرسل إضافة سريعة مثل: 50 قهوة',
        reply_markup: { inline_keyboard: [[{ text: 'فتح مصروفاتي', web_app: { url: appUrl } }]] }
      });
      await tg('setChatMenuButton', {
        chat_id: chatId,
        menu_button: { type: 'web_app', text: 'مصروفاتي', web_app: { url: appUrl } }
      });
    } else {
      const quick = parseQuickAdd(text);
      if (!quick) {
        await tg('sendMessage', { chat_id: chatId, text: 'أرسل إضافة سريعة مثل: 50 قهوة، أو افتح التطبيق من زر القائمة.' });
      } else {
        const s = supabase();
        const household = await q(s.from('households').select('*').eq('id', member.household_id).single());
        const prefs = await q(s.from('user_prefs').select('*')
          .eq('household_id', member.household_id).eq('telegram_id', msg.from.id).maybeSingle());
        let walletId = prefs && prefs.default_wallet_id;
        if (!walletId) {
          const wallets = await q(s.from('wallets').select('id')
            .eq('household_id', member.household_id).eq('active', true).limit(1));
          walletId = wallets[0] && wallets[0].id;
        }
        if (!walletId) {
          await tg('sendMessage', { chat_id: chatId, text: 'أضف محفظة أولًا من التطبيق، فالمحفظة إلزامية لكل قيد.' });
        } else {
          const row = validateEntryInput({
            type: 'expense', category: 'أخرى', item: quick.item, amount: quick.amount,
            currency: household.base_currency, walletId,
            personId: prefs && prefs.default_person_id,
            clientId: `tg:${msg.message_id}:${chatId}`
          }, household.base_currency);
          const entry = await q(s.from('entries').insert(
            { ...row, household_id: member.household_id, created_by: msg.from.id }).select().single());
          await audit(member.household_id, msg.from.id, 'entry_add_quick', entry.id, entry.base_amount_minor);
          await tg('sendMessage', { chat_id: chatId, text: `سُجل: ${quick.item} — ${quick.amount} ${household.base_currency}` });
        }
      }
    }
  } catch (err) {
    await tg('sendMessage', { chat_id: chatId, text: 'تعذر التنفيذ: ' + (err.message || 'خطأ') }).catch(() => {});
  }
  return c.json({ ok: true });
});

// تسجيل Webhook من الخادم نفسه (يحمل رمز البوت) بحماية سر البيئة
app.post('/setup-webhook', async (c) => {
  const secret = process.env.WEBHOOK_SECRET;
  if (!secret || c.req.header('x-setup-secret') !== secret) return c.json({ ok: false }, 403);
  const appUrl = process.env.APP_URL || 'https://mymasrofat.vercel.app';
  const r = await tg('setWebhook', { url: appUrl + '/api/bot', secret_token: secret });
  return c.json({ ok: Boolean(r && r.ok), description: r && r.description });
});

export default async function handler(req, res) {
  const url = `https://${req.headers.host}${req.url}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(',') : v);
  }
  let body;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const buf = Buffer.concat(chunks);
    if (buf.length) body = buf;
  }
  const response = await app.fetch(new Request(url, { method: req.method, headers, body }));
  res.statusCode = response.status;
  response.headers.forEach((value, name) => res.setHeader(name, value));
  res.end(Buffer.from(await response.arrayBuffer()));
}
