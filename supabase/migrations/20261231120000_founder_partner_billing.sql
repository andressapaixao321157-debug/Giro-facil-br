-- Controle financeiro separado da aprovação administrativa dos Parceiros Fundadores.
-- Não altera status, dados pessoais ou números dos parceiros já aprovados.

alter table public.partner_accounts
  add column if not exists billing_status text not null default 'nao_cobrado'
    check (billing_status in ('nao_cobrado','aguardando_pagamento','em_dia','inadimplente','cancelado')),
  add column if not exists billing_type text
    check (billing_type is null or billing_type in ('PIX','BOLETO','CREDIT_CARD')),
  add column if not exists asaas_subscription_id text,
  add column if not exists billing_next_due_date date,
  add column if not exists billing_last_paid_at timestamptz;

create index if not exists partner_accounts_billing_status_idx
  on public.partner_accounts(billing_status, billing_next_due_date);

create table if not exists public.founder_partner_payments (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.payment_orders(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  asaas_payment_id text not null unique,
  asaas_subscription_id text,
  amount numeric(12,2) not null check (amount > 0),
  billing_type text not null check (billing_type in ('PIX','BOLETO','CREDIT_CARD')),
  status text not null,
  due_date date,
  paid_at timestamptz,
  invoice_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists founder_partner_payments_user_created_idx
  on public.founder_partner_payments(user_id, created_at desc);
create index if not exists founder_partner_payments_status_due_idx
  on public.founder_partner_payments(status, due_date);

alter table public.founder_partner_payments enable row level security;
revoke all on table public.founder_partner_payments from public, anon, authenticated;
grant all on table public.founder_partner_payments to service_role;

comment on column public.partner_accounts.billing_status is
  'Estado financeiro separado do status de aprovação da parceria.';
comment on table public.founder_partner_payments is
  'Histórico de cobranças recorrentes dos Parceiros Fundadores, atualizado pelo webhook Asaas.';
