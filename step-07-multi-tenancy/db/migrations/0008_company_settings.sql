-- Step 7, prompt 5: per-company settings (currency, fiscal year start,
-- sales threshold), one row per company. RLS-protected like every other
-- app.* table, and cached in Workers KV under tenantKey(ctx, "settings")
-- (src/company.ts) — the cache is cleared on every successful update, so a
-- stale read can only ever be at most one request stale between an update
-- committing and its own cache-clear running, never indefinitely.
create table app.company_settings (
  org_id text primary key,
  currency text not null default 'USD',
  fiscal_year_start date not null default '2026-01-01',
  sales_threshold numeric(12, 2) not null default 0,
  updated_at timestamptz not null default now()
);

alter table app.company_settings enable row level security;
alter table app.company_settings force row level security;
create policy tenant_isolation on app.company_settings
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- Same reasoning as 0007_tenants_table.sql's grant: a table created after
-- 0005_connector_role.sql's blanket grant needs its own explicit one.
grant select, insert, update on app.company_settings to learn_mcp_step06_connector;
