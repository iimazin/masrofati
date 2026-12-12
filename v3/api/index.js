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

export function verifyTelegramLogin(data, botToken, maxAgeSec = 86400) {
  if (!data || !data.hash || !botToken) return null;
  const { hash, ...rest } = data;
  const check = Object.entries(rest).sort(([a],[b]) => a < b ? -1 : 1)
    .map(([k,v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHash('sha256').update(botToken).digest();
  const calc = crypto.createHmac('sha256', secret).update(check).digest('hex');
  const a = Buffer.from(calc), b = Buffer.from(String(hash));
  if (a.length !== b.length || !crypto.timingSafeEqual(a,b)) return null;
  if (maxAgeSec && Math.abs(Date.now()/1000 - Number(data.auth_date||0)) > maxAgeSec) return null;
  return { id: Number(data.id), first_name: data.first_name || '', last_name: data.last_name || '',
           username: data.username || null };
}
export function makeSession(user, botToken, days = 30) {
  const payload = Buffer.from(JSON.stringify({
    id: user.id, first_name: user.first_name || '', last_name: user.last_name || '',
    username: user.username || null, exp: Math.floor(Date.now()/1000) + days*86400
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', botToken).update(payload).digest('base64url');
  return payload + '.' + sig;
}
export function verifySession(token, botToken) {
  if (!token || !botToken || !String(token).includes('.')) return null;
  const [payload, sig] = String(token).split('.');
  const calc = crypto.createHmac('sha256', botToken).update(payload).digest('base64url');
  const a = Buffer.from(calc), b = Buffer.from(sig || '');
  if (a.length !== b.length || !crypto.timingSafeEqual(a,b)) return null;
  try {
    const u = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return u.exp > Date.now()/1000 ? u : null;
  } catch { return null; }
}
export function budgetAlertLevel(spent, budget) {
  if (!budget || budget <= 0) return 0;
  const pct = spent / budget * 100;
  return pct >= 100 ? 100 : pct >= 80 ? 80 : 0;
}
export function groupEntries(entries, groupBy) {
  const key = e => groupBy === 'category' ? (e.category || 'دخل')
    : groupBy === 'person' ? (e.user_name || e.person_id || 'بلا اسم')
    : groupBy === 'wallet' ? (e.wallet_id || 'على حساب الغير')
    : groupBy === 'day' ? e.date : String(e.date).slice(0,7);
  const map = {};
  for (const e of entries) {
    const k = key(e);
    const g = map[k] || (map[k] = { key: k, count: 0, income: 0, expenses: 0 });
    g.count++;
    if (e.type === 'income') g.income += Number(e.base_amount_minor);
    else g.expenses += Number(e.base_amount_minor);
  }
  return Object.values(map).sort((a,b) => b.expenses - a.expenses);
}
export function analysisByMonth(entries, year) {
  const months = Array.from({length:12}, (_,i) => ({
    month: `${year}-${String(i+1).padStart(2,'0')}`, income: 0, expenses: 0, count: 0 }));
  for (const e of entries) {
    const m = months[Number(String(e.date).slice(5,7)) - 1];
    if (!m) continue;
    m.count++;
    if (e.type === 'income') m.income += Number(e.base_amount_minor);
    else m.expenses += Number(e.base_amount_minor);
  }
  return months.map(m => ({ ...m, surplus: m.income - m.expenses }));
}
export function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  const src = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i+1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i+1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some(c => c.trim() !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some(c => c.trim() !== '')) rows.push(row);
  if (!rows.length) return [];
  const head = rows[0].map(h => h.trim());
  return rows.slice(1).map(r => Object.fromEntries(head.map((h,i) => [h, (r[i] ?? '').trim()])));
}
export function csvEscape(v) {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
export function cairoParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo',
    year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit',
    hour12:false, weekday:'short' }).formatToParts(now);
  const get = t => parts.find(x => x.type === t)?.value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`,
           month: `${get('year')}-${get('month')}`, day: Number(get('day')),
           hour: Number(get('hour')) % 24, weekday: get('weekday') };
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

async function ensureHousehold(user, householdId, inviteToken) {
  const s = supabase();
  const name = [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || 'مستخدم';
  await q(s.from('users').upsert({ telegram_id: user.id, name, username: user.username || null }));
  if (inviteToken) {
    const invite = await q(s.from('invites').select('*').eq('token', inviteToken).maybeSingle());
    if (invite && !invite.revoked && (!invite.expires_at || new Date(invite.expires_at) > new Date())) {
      const existing = await q(s.from('members').select('*')
        .eq('household_id', invite.household_id).eq('telegram_id', user.id).maybeSingle());
      if (!existing) {
        await q(s.from('members').insert({
          household_id: invite.household_id, telegram_id: user.id,
          role: invite.role === 'viewer' ? 'viewer' : 'member' }));
        await q(s.from('invites').update({ used_by: user.id }).eq('token', inviteToken));
        await audit(invite.household_id, user.id, 'member_join_invite', inviteToken);
        const owners = await q(s.from('members').select('telegram_id')
          .eq('household_id', invite.household_id).eq('role', 'owner'));
        for (const o of owners) await notify(invite.household_id, o.telegram_id, 'member_join',
          'عضو جديد في الأسرة', name + ' انضم برابط الدعوة', null, true);
      }
      householdId = invite.household_id;
    }
  }
  let memberships = await q(s.from('members').select('*').eq('telegram_id', user.id));
  if (!memberships.length) {
    const household = await q(s.from('households')
      .insert({ name: 'أسرة ' + name }).select().single());
    await q(s.from('members')
      .insert({ household_id: household.id, telegram_id: user.id, role: 'owner' }));
    await q(s.from('categories').insert(
      DEFAULT_CATEGORIES.map(([n, g]) => ({ household_id: household.id, name: n, grp: g }))));
    await audit(household.id, user.id, 'household_created', household.id);
    memberships = await q(s.from('members').select('*').eq('telegram_id', user.id));
  }
  const member = memberships.find(m => m.household_id === householdId) || memberships[0];
  return { ...member, memberships };
}
async function notify(householdId, telegramId, kind, title, body, ref, telegramToo) {
  try {
    await supabase().from('notifications').insert(
      { household_id: householdId, telegram_id: telegramId, kind, title, body: body || null, ref: ref || null });
    if (telegramToo && process.env.BOT_TOKEN)
      await tg('sendMessage', { chat_id: telegramId, text: title + (body ? '\n' + body : '') });
  } catch { /* الإشعار لا يعطل العملية */ }
}
async function notifyMembers(householdId, kind, title, body, ref, exceptId, telegramToo) {
  const members = await q(supabase().from('members').select('telegram_id').eq('household_id', householdId));
  for (const m of members) if (m.telegram_id !== exceptId)
    await notify(householdId, m.telegram_id, kind, title, body, ref, telegramToo);
}
async function checkBudgetAlerts(householdId, category, month) {
  try {
    const s = supabase();
    const budget = await q(s.from('budgets').select('*').eq('household_id', householdId)
      .eq('category', category).eq('month', month).maybeSingle());
    if (!budget) return;
    const rows = await q(s.from('entries').select('base_amount_minor').eq('household_id', householdId)
      .eq('status', 'active').eq('type', 'expense').eq('category', category)
      .gte('date', month + '-01').lt('date', nextMonth(month) + '-01'));
    const spent = rows.reduce((a, e) => a + Number(e.base_amount_minor), 0);
    const level = budgetAlertLevel(spent, Number(budget.amount_minor));
    if (!level) return;
    const { error } = await s.from('alert_log').insert(
      { household_id: householdId, kind: 'budget', ref: category + ':' + level, period: month });
    if (error) return; // سبق التنبيه لهذا الحد هذا الشهر
    await notifyMembers(householdId, 'budget_alert',
      level >= 100 ? 'تجاوزت ميزانية ' + category : 'اقتربت ميزانية ' + category + ' من حدها',
      'المصروف حتى الآن ' + spent + ' من ' + budget.amount_minor + ' (وحدات صغرى) في ' + month,
      category, null, true);
  } catch { /* التنبيه لا يعطل العملية */ }
}

// ---------- التطبيق ----------
const app = new Hono().basePath('/api');

app.get('/health', (c) => c.json({
  ok: true, app: 'masrofati-v3',
  supabaseConfigured: Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY),
  botConfigured: Boolean(process.env.BOT_TOKEN)
}));

app.use('*', async (c, next) => {
  const pub = ['/api/health', '/api/bot', '/api/setup-webhook', '/api/cron'];
  if (pub.includes(c.req.path) || c.req.path.startsWith('/api/auth/')) return next();
  const user = verifyInitData(c.req.header('x-telegram-init-data'), process.env.BOT_TOKEN)
    || verifySession(c.req.header('x-session-token'), process.env.BOT_TOKEN);
  if (!user) return c.json({ ok: false, code: 'UNAUTHORIZED', message: 'افتح التطبيق من تليجرام أو سجل دخولك في المتصفح' }, 401);
  const member = await ensureHousehold(user, c.req.header('x-household-id'), c.req.header('x-invite-token'));
  c.set('user', user);
  c.set('householdId', member.household_id);
  c.set('role', member.role);
  c.set('memberships', member.memberships);
  const readOnlyOk = ['/api/bootstrap', '/api/search', '/api/analysis', '/api/export',
    '/api/prefs', '/api/notifications/read'];
  if (member.role === 'viewer' && c.req.method !== 'GET' && !readOnlyOk.includes(c.req.path))
    return c.json({ ok: false, code: 'VIEWER_ONLY', message: 'دورك مشاهد فقط في هذه الأسرة' }, 403);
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
  const transfersAll = await q(s.from('transfers').select('*').eq('household_id', h)
    .order('date', { ascending: false }));
  for (const t of transfersAll) {
    if (walletBalances[t.from_wallet_id] !== undefined) walletBalances[t.from_wallet_id] -= Number(t.amount_minor);
    if (walletBalances[t.to_wallet_id] !== undefined) walletBalances[t.to_wallet_id] += Number(t.amount_minor);
  }
  const [rates, unread, memberRows] = await Promise.all([
    q(s.from('rates').select('*').eq('household_id', h)),
    q(s.from('notifications').select('id')
      .eq('household_id', h).eq('telegram_id', c.get('user').id).eq('is_read', false)),
    q(s.from('members').select('*').eq('household_id', h))
  ]);
  const householdNames = {};
  for (const m of c.get('memberships') || []) {
    const hh = await q(s.from('households').select('id,name').eq('id', m.household_id).maybeSingle());
    if (hh) householdNames[hh.id] = hh.name;
  }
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
    summary: computeSummary(entries, groups, split), split,
    transfers: transfersAll.slice(0, 20), rates,
    notificationsUnread: Array.isArray(unread) ? unread.length : 0,
    members: memberRows,
    memberships: (c.get('memberships') || []).map(m => ({ ...m, householdName: householdNames[m.household_id] || '' }))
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
  if (entry.type === 'expense') await checkBudgetAlerts(hid(c), entry.category, String(entry.date).slice(0,7));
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
  if (entry.type === 'expense') await checkBudgetAlerts(hid(c), entry.category, String(entry.date).slice(0,7));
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


// ---------- المرحلة الثانية: تحليل وتحويل وصرف وتصدير ودعوات ----------
// دخول المتصفح: ودجت تيليجرام أو رمز من البوت (نمط مِحور)
app.post('/auth/telegram-login', async (c) => {
  const user = verifyTelegramLogin(await c.req.json(), process.env.BOT_TOKEN);
  if (!user) return c.json({ ok: false, message: 'توقيع غير صالح' }, 401);
  await ensureHousehold(user);
  return c.json({ ok: true, session: makeSession(user, process.env.BOT_TOKEN), user });
});
app.post('/auth/code-login', async (c) => {
  const { code } = await c.req.json();
  const hash = crypto.createHash('sha256').update(String(code || '').trim()).digest('hex');
  const row = await q(supabase().from('users').select('*').eq('login_code_hash', hash).maybeSingle());
  if (!row || !row.login_code_expires || new Date(row.login_code_expires) < new Date())
    return c.json({ ok: false, message: 'رمز غير صالح أو منتهي؛ اطلب /login من البوت' }, 401);
  await q(supabase().from('users').update({ login_code_hash: null, login_code_expires: null })
    .eq('telegram_id', row.telegram_id));
  const user = { id: Number(row.telegram_id), first_name: row.name, username: row.username };
  await ensureHousehold(user);
  return c.json({ ok: true, session: makeSession(user, process.env.BOT_TOKEN), user });
});

// التحليل والسنة
app.post('/analysis', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const year = /^\d{4}$/.test(body.year || '') ? body.year : String(new Date().getUTCFullYear());
  const s = supabase(), h = hid(c);
  const [entries, categories, people] = await Promise.all([
    q(s.from('entries').select('*').eq('household_id', h).eq('status', 'active')
      .gte('date', year + '-01-01').lt('date', (Number(year) + 1) + '-01-01')),
    q(s.from('categories').select('*').eq('household_id', h)),
    q(s.from('people').select('*').eq('household_id', h))
  ]);
  const groups = Object.fromEntries(categories.map(x => [x.name, x.grp]));
  const personNames = Object.fromEntries(people.map(x => [x.id, x.name]));
  const named = entries.map(e => ({ ...e, user_name: e.user_name || personNames[e.person_id] || null }));
  return c.json({ ok: true, year, months: analysisByMonth(entries, year),
    summary: computeSummary(entries, groups),
    byCategory: groupEntries(entries.filter(e => e.type === 'expense'), 'category'),
    byPerson: groupEntries(named, 'person'),
    byWallet: groupEntries(entries, 'wallet') });
});

// بحث متقدم وتجميع بحسب (نمط مِحور)
app.post('/search', async (c) => {
  const b = await c.req.json().catch(() => ({}));
  let query = supabase().from('entries').select('*').eq('household_id', hid(c))
    .eq('status', b.trash ? 'deleted' : 'active').order('date', { ascending: false }).limit(500);
  if (b.type) query = query.eq('type', b.type);
  if (b.category) query = query.eq('category', b.category);
  if (b.personId) query = query.eq('person_id', b.personId);
  if (b.walletId) query = query.eq('wallet_id', b.walletId);
  if (b.from) query = query.gte('date', b.from);
  if (b.to) query = query.lte('date', b.to);
  if (b.externalOnly) query = query.eq('external_payer', true);
  let entries = await q(query);
  if (b.q) {
    const needle = String(b.q).trim();
    entries = entries.filter(e => [e.item, e.category, e.source, e.notes, e.user_name]
      .some(v => v && String(v).includes(needle)));
  }
  if (b.minAmount) entries = entries.filter(e => Number(e.base_amount_minor) >= Number(b.minAmount));
  if (b.maxAmount) entries = entries.filter(e => Number(e.base_amount_minor) <= Number(b.maxAmount));
  return c.json({ ok: true, entries,
    groups: b.groupBy ? groupEntries(entries, b.groupBy) : null });
});

// سلة المحذوفات ونسخ قيد وتحرير جماعي (نمط مِحور)
app.post('/entries/:id/restore', async (c) => {
  const entry = await q(supabase().from('entries').update({ status: 'active' })
    .eq('id', c.req.param('id')).eq('household_id', hid(c)).select().single());
  await audit(hid(c), c.get('user').id, 'entry_restore', entry.id, entry.base_amount_minor);
  return c.json({ ok: true, entry });
});
app.delete('/entries/:id/permanent', async (c) => {
  if (c.get('role') !== 'owner') throw { code: 'OWNER_ONLY', message: 'الحذف النهائي للمالك فقط' };
  await q(supabase().from('entries').delete()
    .eq('id', c.req.param('id')).eq('household_id', hid(c)).eq('status', 'deleted'));
  await audit(hid(c), c.get('user').id, 'entry_delete_permanent', c.req.param('id'));
  return c.json({ ok: true });
});
app.post('/entries/:id/duplicate', async (c) => {
  const src = await q(supabase().from('entries').select('*')
    .eq('id', c.req.param('id')).eq('household_id', hid(c)).maybeSingle());
  if (!src) throw { code: 'NOT_FOUND', message: 'القيد غير موجود' };
  const { id, created_at, ...rest } = src;
  const entry = await q(supabase().from('entries').insert({
    ...rest, status: 'active', date: new Date().toISOString().slice(0, 10),
    client_id: 'dup:' + id + ':' + Date.now(), created_by: c.get('user').id
  }).select().single());
  await audit(hid(c), c.get('user').id, 'entry_duplicate', entry.id, entry.base_amount_minor);
  return c.json({ ok: true, entry });
});
app.post('/entries/bulk', async (c) => {
  const b = await c.req.json();
  const ids = Array.isArray(b.ids) ? b.ids.slice(0, 200) : [];
  if (!ids.length) throw { code: 'NO_IDS', message: 'اختر قيودًا أولًا' };
  let patch = null;
  if (b.action === 'delete') patch = { status: 'deleted' };
  else if (b.action === 'restore') patch = { status: 'active' };
  else if (b.action === 'category' && b.value) patch = { category: String(b.value).trim() };
  else if (b.action === 'person') patch = { person_id: b.value || null };
  else if (b.action === 'wallet' && b.value) {
    await assertOwned(c, { wallet_id: b.value });
    patch = { wallet_id: b.value, external_payer: false };
  }
  if (!patch) throw { code: 'BAD_ACTION', message: 'إجراء غير معروف' };
  const rows = await q(supabase().from('entries').update(patch)
    .eq('household_id', hid(c)).in('id', ids).select('id'));
  await audit(hid(c), c.get('user').id, 'entries_bulk_' + b.action, String(rows.length));
  return c.json({ ok: true, count: rows.length });
});

// التحويل بين المحافظ
app.post('/transfers', async (c) => {
  const household = await householdRow(c);
  const b = await c.req.json();
  if (!b.fromWalletId || !b.toWalletId || b.fromWalletId === b.toWalletId)
    throw { code: 'BAD_TRANSFER', message: 'اختر محفظتين مختلفتين' };
  await assertOwned(c, { wallet_id: b.fromWalletId });
  await assertOwned(c, { wallet_id: b.toWalletId });
  const transfer = await q(supabase().from('transfers').insert({
    household_id: hid(c), from_wallet_id: b.fromWalletId, to_wallet_id: b.toWalletId,
    amount_minor: parseAmountToMinor(b.amount, household.base_currency),
    date: b.date || new Date().toISOString().slice(0, 10),
    notes: b.notes || null, created_by: c.get('user').id
  }).select().single());
  await audit(hid(c), c.get('user').id, 'transfer', transfer.id, transfer.amount_minor);
  return c.json({ ok: true, transfer });
});
app.delete('/transfers/:id', async (c) => {
  await q(supabase().from('transfers').delete()
    .eq('id', c.req.param('id')).eq('household_id', hid(c)));
  await audit(hid(c), c.get('user').id, 'transfer_delete', c.req.param('id'));
  return c.json({ ok: true });
});

// أسعار الصرف: يدوية أو تحديث من مصدر مجاني بلا مفتاح
app.put('/rates', async (c) => {
  const b = await c.req.json();
  const currency = String(b.currency || '').toUpperCase();
  if (MINOR_EXPONENTS[currency] === undefined || !(Number(b.rate) > 0))
    throw { code: 'BAD_RATE', message: 'عملة أو سعر غير صالح' };
  const rate = await q(supabase().from('rates').upsert({
    household_id: hid(c), currency, rate: Number(b.rate),
    source: 'manual', updated_at: new Date().toISOString()
  }).select().single());
  return c.json({ ok: true, rate });
});
app.post('/rates/refresh', async (c) => {
  const household = await householdRow(c);
  const res = await fetch('https://open.er-api.com/v6/latest/' + household.base_currency);
  const data = await res.json().catch(() => null);
  if (!data || data.result !== 'success' || !data.rates)
    throw { code: 'FX_SOURCE', message: 'تعذر جلب أسعار الصرف الآن' };
  const rows = Object.keys(MINOR_EXPONENTS)
    .filter(cur => cur !== household.base_currency && data.rates[cur] > 0)
    .map(cur => ({ household_id: hid(c), currency: cur, rate: 1 / data.rates[cur],
      source: 'open.er-api.com', updated_at: new Date().toISOString() }));
  await q(supabase().from('rates').upsert(rows));
  return c.json({ ok: true, rates: rows, updated: data.time_last_update_utc || null });
});

// تصدير ونسخ احتياطي واستيراد CSV
function entriesCsv(entries, people, wallets) {
  const pn = Object.fromEntries(people.map(p => [p.id, p.name]));
  const wn = Object.fromEntries(wallets.map(w => [w.id, w.name]));
  const head = ['date','type','category','item','source','amount_minor','currency',
    'base_amount_minor','fx_rate','person','wallet','external_payer','notes'];
  const lines = entries.map(e => [e.date, e.type, e.category || '', e.item || '', e.source || '',
    e.amount_minor, e.currency, e.base_amount_minor, e.fx_rate || '',
    pn[e.person_id] || e.user_name || '', wn[e.wallet_id] || '',
    e.external_payer ? 'yes' : '', e.notes || ''].map(csvEscape).join(','));
  return [head.join(','), ...lines].join('\n');
}
app.post('/export', async (c) => {
  const b = await c.req.json().catch(() => ({}));
  const s = supabase(), h = hid(c);
  const [household, people, wallets, categories, entries, budgets, recurring, transfers] =
    await Promise.all([
      householdRow(c),
      q(s.from('people').select('*').eq('household_id', h)),
      q(s.from('wallets').select('*').eq('household_id', h)),
      q(s.from('categories').select('*').eq('household_id', h)),
      q(s.from('entries').select('*').eq('household_id', h).order('date')),
      q(s.from('budgets').select('*').eq('household_id', h)),
      q(s.from('recurring_rules').select('*').eq('household_id', h)),
      q(s.from('transfers').select('*').eq('household_id', h))
    ]);
  const stamp = new Date().toISOString().slice(0, 10);
  if (b.format === 'json')
    return c.json({ ok: true, filename: `masrofati-backup-${stamp}.json`,
      content: JSON.stringify({ exportedAt: new Date().toISOString(), household, people,
        wallets, categories, entries, budgets, recurring, transfers }, null, 2) });
  return c.json({ ok: true, filename: `masrofati-entries-${stamp}.csv`,
    content: entriesCsv(entries, people, wallets) });
});
app.post('/import', async (c) => {
  const household = await householdRow(c);
  const b = await c.req.json();
  const rows = parseCsv(b.csv || '');
  if (!rows.length) throw { code: 'EMPTY_CSV', message: 'الملف فارغ أو بلا عناوين' };
  const s = supabase(), h = hid(c);
  const [people, wallets] = await Promise.all([
    q(s.from('people').select('*').eq('household_id', h)),
    q(s.from('wallets').select('*').eq('household_id', h))
  ]);
  const walletByName = Object.fromEntries(wallets.map(w => [w.name, w.id]));
  const personByName = Object.fromEntries(people.map(p => [p.name, p.id]));
  let imported = 0; const errors = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    try {
      const external = /^(yes|true|1|نعم)$/i.test(r.external_payer || '');
      const walletId = external ? null : (walletByName[r.wallet] || null);
      if (!external && !walletId) throw { message: 'محفظة غير موجودة: ' + (r.wallet || '—') };
      const amountMinor = r.amount_minor ? Number(r.amount_minor) : undefined;
      const row = validateEntryInput({
        type: r.type === 'income' ? 'income' : 'expense',
        category: r.category, item: r.item, source: r.source,
        amount: r.amount, amountMinor, currency: r.currency || household.base_currency,
        fxRate: r.fx_rate ? Number(r.fx_rate) : undefined,
        date: r.date, walletId, externalPayer: external,
        userName: external ? r.person : '', personId: personByName[r.person] || null,
        notes: r.notes,
        clientId: 'import:' + crypto.createHash('sha256')
          .update(JSON.stringify(r) + h).digest('hex').slice(0, 24)
      }, household.base_currency);
      await q(s.from('entries').insert({ ...row, household_id: h, created_by: c.get('user').id }));
      imported++;
    } catch (e) { errors.push('سطر ' + (i + 2) + ': ' + (e.message || 'خطأ')); }
  }
  await audit(h, c.get('user').id, 'import_csv', String(imported));
  return c.json({ ok: true, imported, errors: errors.slice(0, 20) });
});

// الدعوات والصلاحيات والأعضاء
function ownerOnly(c) {
  if (c.get('role') !== 'owner') throw { code: 'OWNER_ONLY', message: 'للمالك فقط' };
}
app.post('/invites', async (c) => {
  ownerOnly(c);
  const b = await c.req.json().catch(() => ({}));
  const token = crypto.randomBytes(12).toString('base64url');
  const days = Math.min(90, Math.max(1, Number(b.days) || 7));
  const invite = await q(supabase().from('invites').insert({
    token, household_id: hid(c), role: b.role === 'viewer' ? 'viewer' : 'member',
    expires_at: new Date(Date.now() + days * 86400000).toISOString(),
    created_by: c.get('user').id
  }).select().single());
  const appUrl = process.env.APP_URL || 'https://mymasrofat.vercel.app';
  return c.json({ ok: true, invite,
    telegramLink: 'https://t.me/MyMasrofatBot?start=join_' + token,
    browserLink: appUrl + '/?join=' + token });
});
app.get('/invites', async (c) => {
  ownerOnly(c);
  const invites = await q(supabase().from('invites').select('*')
    .eq('household_id', hid(c)).order('created_at', { ascending: false }));
  return c.json({ ok: true, invites });
});
app.delete('/invites/:token', async (c) => {
  ownerOnly(c);
  await q(supabase().from('invites').update({ revoked: true })
    .eq('token', c.req.param('token')).eq('household_id', hid(c)));
  return c.json({ ok: true });
});
app.get('/members', async (c) => {
  const members = await q(supabase().from('members').select('*').eq('household_id', hid(c)));
  const users = await q(supabase().from('users').select('telegram_id,name,username')
    .in('telegram_id', members.map(m => m.telegram_id)));
  const names = Object.fromEntries(users.map(u => [u.telegram_id, u]));
  return c.json({ ok: true, members: members.map(m => ({ ...m,
    name: (names[m.telegram_id] || {}).name || '', username: (names[m.telegram_id] || {}).username || null })) });
});
app.patch('/members/:id', async (c) => {
  ownerOnly(c);
  const b = await c.req.json();
  if (!['member', 'viewer'].includes(b.role)) throw { code: 'BAD_ROLE', message: 'دور غير صالح' };
  const member = await q(supabase().from('members').update({ role: b.role })
    .eq('household_id', hid(c)).eq('telegram_id', Number(c.req.param('id')))
    .neq('role', 'owner').select().single());
  return c.json({ ok: true, member });
});
app.delete('/members/:id', async (c) => {
  ownerOnly(c);
  const target = Number(c.req.param('id'));
  if (target === c.get('user').id) throw { code: 'BAD', message: 'لا تحذف نفسك' };
  await q(supabase().from('members').delete().eq('household_id', hid(c))
    .eq('telegram_id', target).neq('role', 'owner'));
  await audit(hid(c), c.get('user').id, 'member_remove', String(target));
  return c.json({ ok: true });
});
app.post('/household/transfer-owner', async (c) => {
  ownerOnly(c);
  const b = await c.req.json();
  const target = Number(b.telegramId);
  const member = await q(supabase().from('members').select('*')
    .eq('household_id', hid(c)).eq('telegram_id', target).maybeSingle());
  if (!member) throw { code: 'NOT_FOUND', message: 'العضو غير موجود' };
  await q(supabase().from('members').update({ role: 'owner' })
    .eq('household_id', hid(c)).eq('telegram_id', target));
  await q(supabase().from('members').update({ role: 'member' })
    .eq('household_id', hid(c)).eq('telegram_id', c.get('user').id));
  await audit(hid(c), c.get('user').id, 'transfer_owner', String(target));
  return c.json({ ok: true });
});

// التصنيفات
app.post('/categories', async (c) => {
  const b = await c.req.json();
  if (!String(b.name || '').trim()) throw { code: 'NAME_REQUIRED', message: 'اسم النوع مطلوب' };
  const category = await q(supabase().from('categories').insert({
    household_id: hid(c), name: String(b.name).trim(),
    grp: GROUPS.includes(b.grp) ? b.grp : 'رغبات'
  }).select().single());
  return c.json({ ok: true, category });
});
app.patch('/categories/:id', async (c) => {
  const b = await c.req.json();
  const patch = {};
  if (b.grp && GROUPS.includes(b.grp)) patch.grp = b.grp;
  if (b.name) patch.name = String(b.name).trim();
  const category = await q(supabase().from('categories').update(patch)
    .eq('id', c.req.param('id')).eq('household_id', hid(c)).select().single());
  return c.json({ ok: true, category });
});
app.delete('/categories/:id', async (c) => {
  await q(supabase().from('categories').delete()
    .eq('id', c.req.param('id')).eq('household_id', hid(c)));
  return c.json({ ok: true });
});

// مركز الإشعارات وسجل النشاط
app.get('/notifications', async (c) => {
  const notifications = await q(supabase().from('notifications').select('*')
    .eq('household_id', hid(c)).eq('telegram_id', c.get('user').id)
    .order('created_at', { ascending: false }).limit(50));
  return c.json({ ok: true, notifications });
});
app.post('/notifications/read', async (c) => {
  const b = await c.req.json().catch(() => ({}));
  let query = supabase().from('notifications').update({ is_read: true })
    .eq('household_id', hid(c)).eq('telegram_id', c.get('user').id);
  if (b.id) query = query.eq('id', b.id);
  await q(query);
  return c.json({ ok: true });
});
app.get('/activity', async (c) => {
  const rows = await q(supabase().from('audit_log').select('*')
    .eq('household_id', hid(c)).order('id', { ascending: false }).limit(50));
  const ids = [...new Set(rows.map(r => r.telegram_id).filter(Boolean))];
  const users = ids.length ? await q(supabase().from('users')
    .select('telegram_id,name').in('telegram_id', ids)) : [];
  const names = Object.fromEntries(users.map(u => [u.telegram_id, u.name]));
  return c.json({ ok: true, activity: rows.map(r => ({ ...r, name: names[r.telegram_id] || '' })) });
});

// تفضيلات الإشعارات والملخصات (داخل user_prefs.settings)
app.put('/prefs/settings', async (c) => {
  const b = await c.req.json();
  const existing = await q(supabase().from('user_prefs').select('*')
    .eq('household_id', hid(c)).eq('telegram_id', c.get('user').id).maybeSingle());
  const settings = { ...((existing && existing.settings) || {}), ...(b.settings || {}) };
  const prefs = await q(supabase().from('user_prefs').upsert({
    household_id: hid(c), telegram_id: c.get('user').id,
    default_person_id: existing ? existing.default_person_id : null,
    default_wallet_id: existing ? existing.default_wallet_id : null,
    split: existing ? existing.split : null, settings
  }).select().single());
  return c.json({ ok: true, prefs });
});

// الكرون: تذكير متكرر، تنبيه ميزانيات، ملخصات، تقرير أسبوعي، نسخ شهري
async function householdSummaryText(household, month) {
  const entries = await q(supabase().from('entries').select('*')
    .eq('household_id', household.id).eq('status', 'active')
    .gte('date', month + '-01').lt('date', nextMonth(month) + '-01'));
  const s = computeSummary(entries, {});
  const fmt = v => (v / 100).toLocaleString('ar-EG');
  return `ملخص ${month} — الدخل ${fmt(s.income)}، المصروفات ${fmt(s.expenses)}، الفائض ${fmt(s.surplus)} ${household.base_currency}`;
}
app.all('/cron', async (c) => {
  const secret = process.env.CRON_SECRET || process.env.WEBHOOK_SECRET;
  if (secret && c.req.header('x-cron-secret') !== secret && c.req.query('secret') !== secret)
    return c.json({ ok: false }, 403);
  const s = supabase();
  const now = cairoParts();
  const households = await q(s.from('households').select('*'));
  let sent = 0;
  for (const household of households) {
    const rules = await q(s.from('recurring_rules').select('*').eq('household_id', household.id));
    for (const rule of dueRecurring(rules, new Date(now.date + 'T12:00:00Z'))) {
      const { error } = await s.from('alert_log').insert({
        household_id: household.id, kind: 'recurring', ref: rule.id, period: now.month });
      if (!error) {
        await notifyMembers(household.id, 'recurring_due',
          'متكرر مستحق: ' + rule.item,
          'أكّد الدفع أو تخطَّ الشهر من رئيسة التطبيق', rule.id, null, true);
        sent++;
      }
    }
    const budgets = await q(s.from('budgets').select('*')
      .eq('household_id', household.id).eq('month', now.month));
    for (const b of budgets) await checkBudgetAlerts(household.id, b.category, now.month);
    const prefsRows = await q(s.from('user_prefs').select('*').eq('household_id', household.id));
    for (const p of prefsRows) {
      const st = p.settings || {};
      const summary = await householdSummaryText(household, now.month);
      const jobs = [
        ['morning', st.morningEnabled, Number(st.morningHour ?? 8), 'صباحك في مصروفاتي'],
        ['evening', st.eveningEnabled, Number(st.eveningHour ?? 21), 'مساؤك في مصروفاتي'],
        ['weekly', st.weeklyEnabled && now.weekday === 'Fri', Number(st.weeklyHour ?? 20), 'تقريرك الأسبوعي']
      ];
      for (const [kind, enabled, hour, title] of jobs) {
        const lastKey = 'last_' + kind;
        if (enabled && now.hour === hour && st[lastKey] !== now.date) {
          await notify(household.id, p.telegram_id, kind + '_summary', title, summary, null, true);
          st[lastKey] = now.date;
          await q(s.from('user_prefs').update({ settings: st })
            .eq('household_id', household.id).eq('telegram_id', p.telegram_id));
          sent++;
        }
      }
      if (st.monthlyBackup && now.day === 1 && now.hour === 9 && st.last_backup !== now.month) {
        const [people, wallets, entries] = await Promise.all([
          q(s.from('people').select('*').eq('household_id', household.id)),
          q(s.from('wallets').select('*').eq('household_id', household.id)),
          q(s.from('entries').select('*').eq('household_id', household.id).order('date'))
        ]);
        const form = new FormData();
        form.append('chat_id', String(p.telegram_id));
        form.append('caption', 'نسختك الشهرية من مصروفاتي');
        form.append('document', new Blob([entriesCsv(entries, people, wallets)],
          { type: 'text/csv' }), `masrofati-${now.month}.csv`);
        await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/sendDocument`,
          { method: 'POST', body: form }).catch(() => {});
        st.last_backup = now.month;
        await q(s.from('user_prefs').update({ settings: st })
          .eq('household_id', household.id).eq('telegram_id', p.telegram_id));
        sent++;
      }
    }
  }
  return c.json({ ok: true, sent, at: now });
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
    const joinMatch = text.match(/^\/start\s+join_(\S+)$/);
    const member = await ensureHousehold(msg.from, null, joinMatch ? joinMatch[1] : null);
    if (text === '/help') {
      await tg('sendMessage', { chat_id: chatId, text:
        'مصروفاتي:\n• افتح التطبيق من زر القائمة.\n• إضافة سريعة: أرسل «50 قهوة» فيُسجل بافتراضياتك.\n' +
        '• /today ملخص الشهر.\n• /login رمز دخول المتصفح.\n• المتكرر لا يُخصم تلقائيًا؛ أكّده من الرئيسة.' });
    } else if (text === '/login') {
      const code = String(Math.floor(10000000 + Math.random() * 90000000));
      await q(supabase().from('users').update({
        login_code_hash: crypto.createHash('sha256').update(code).digest('hex'),
        login_code_expires: new Date(Date.now() + 600000).toISOString()
      }).eq('telegram_id', msg.from.id));
      await tg('sendMessage', { chat_id: chatId,
        text: 'رمز دخول المتصفح (10 دقائق): ' + code + '\nافتح ' + appUrl + ' وأدخله هناك.' });
    } else if (text === '/today') {
      const household = await q(supabase().from('households').select('*')
        .eq('id', member.household_id).single());
      await tg('sendMessage', { chat_id: chatId,
        text: await householdSummaryText(household, cairoParts().month) });
    } else if (text.startsWith('/start')) {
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
