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
