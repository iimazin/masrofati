-- مصروفاتي v3 — مخطط Supabase (مسودة مرحلة 1)
create extension if not exists pgcrypto;

create table if not exists households (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  base_currency text not null default 'EGP',
  split int[] not null default '{50,30,20}',
  savings_target_minor bigint,
  savings_goal_deadline date,
  created_at timestamptz default now()
);
create table if not exists users (
  telegram_id bigint primary key,
  name text not null,
  username text,
  created_at timestamptz default now()
);
create table if not exists members (
  household_id uuid references households(id) on delete cascade,
  telegram_id bigint references users(telegram_id) on delete cascade,
  role text not null default 'member' check (role in ('owner','member')),
  primary key (household_id, telegram_id)
);
create table if not exists people (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  name text not null, active boolean default true,
  created_at timestamptz default now()
);
create table if not exists wallets (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  name text not null, opening_minor bigint not null default 0,
  active boolean default true, created_at timestamptz default now()
);
create table if not exists categories (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  name text not null, grp text not null default 'رغبات',
  unique (household_id, name)
);
create table if not exists entries (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  client_id text, type text not null check (type in ('expense','income')),
  date date not null, category text, item text, source text,
  amount_minor bigint not null, currency text not null,
  base_amount_minor bigint not null, fx_rate numeric,
  person_id uuid references people(id), user_name text,
  wallet_id uuid references wallets(id),
  external_payer boolean default false,
  notes text, status text default 'active',
  created_by bigint, created_at timestamptz default now(),
  unique (household_id, client_id)
);
create index if not exists entries_household_date on entries (household_id, date desc);
create table if not exists budgets (
  household_id uuid not null references households(id) on delete cascade,
  category text not null, month text not null,
  amount_minor bigint not null, thresholds jsonb,
  primary key (household_id, category, month)
);
create table if not exists recurring_rules (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  category text not null, item text not null,
  amount_minor bigint not null, currency text not null,
  day_of_month int not null, start_date date not null,
  enabled boolean default true, last_run_ym text, notes text,
  created_at timestamptz default now()
);
create table if not exists user_prefs (
  household_id uuid not null references households(id) on delete cascade,
  telegram_id bigint not null,
  default_person_id uuid, default_wallet_id uuid, split int[],
  primary key (household_id, telegram_id)
);
create table if not exists invites (
  token text primary key,
  household_id uuid not null references households(id) on delete cascade,
  role text default 'member', expires_at timestamptz, used_by bigint
);
create table if not exists audit_log (
  id bigint generated always as identity primary key,
  household_id uuid, telegram_id bigint, action text, ref text,
  amount_minor bigint, created_at timestamptz default now()
);
create table if not exists transfers (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  from_wallet_id uuid not null references wallets(id),
  to_wallet_id uuid not null references wallets(id),
  amount_minor bigint not null, date date not null default current_date,
  notes text, created_by bigint, created_at timestamptz default now()
);
create table if not exists rates (
  household_id uuid not null references households(id) on delete cascade,
  currency text not null, rate numeric not null,
  source text default 'manual', updated_at timestamptz default now(),
  primary key (household_id, currency)
);
create table if not exists notifications (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  telegram_id bigint not null, kind text not null, title text not null, body text,
  ref text, is_read boolean default false, created_at timestamptz default now()
);
create index if not exists notifications_user on notifications (telegram_id, is_read, created_at desc);
create table if not exists alert_log (
  household_id uuid not null references households(id) on delete cascade,
  kind text not null, ref text not null, period text not null,
  sent_at timestamptz default now(),
  primary key (household_id, kind, ref, period)
);
alter table invites add column if not exists created_at timestamptz default now();
alter table invites add column if not exists created_by bigint;
alter table invites add column if not exists revoked boolean default false;
alter table user_prefs add column if not exists settings jsonb default '{}'::jsonb;
alter table users add column if not exists login_code_hash text;
alter table users add column if not exists login_code_expires timestamptz;
alter table entries add column if not exists tags text[] default '{}';
alter table members drop constraint if exists members_role_check;
alter table members add constraint members_role_check check (role in ('owner','member','viewer'));
