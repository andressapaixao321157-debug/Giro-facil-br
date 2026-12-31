-- Link da cobrança corrente para acesso rápido pelo painel administrativo.
alter table public.partner_accounts
  add column if not exists billing_payment_url text;
