-- Step 7, prompt 4: the tenant router's own routing table. Lives in the
-- shared database because that's the one place reachable before you know
-- which database a tenant's data actually lives in — the chicken-and-egg
-- problem every "route per tenant" design has to solve somehow.
--
-- A company with no row here is "shared" (the default for every company
-- today — every existing row-level-security table from step 6 already
-- scopes its data correctly for that tier with no change). A row only
-- needs to exist for a company promoted to the enterprise tier, naming the
-- Env binding its own dedicated Hyperdrive config is bound under.
--
-- RLS is enabled and forced here too, same as every other app.* table:
-- a company's own row names which binding reaches ITS data, and no company
-- has any reason to see another's routing info either.
create table app.tenants (
  org_id text primary key,
  tier text not null check (tier in ('shared', 'enterprise')),
  -- Only meaningful (and required) for an enterprise row — enforced by the
  -- CHECK below rather than leaving it to application code to remember.
  database_binding text,
  constraint enterprise_tier_has_binding check (
    (tier = 'shared' and database_binding is null)
    or (tier = 'enterprise' and database_binding is not null)
  )
);

alter table app.tenants enable row level security;
alter table app.tenants force row level security;
create policy tenant_isolation on app.tenants
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- 0005's "GRANT ... ON ALL TABLES IN SCHEMA app" only ever applied to the
-- tables that existed at the moment it ran — Postgres doesn't retroactively
-- extend a GRANT to a table created later, so every table added since
-- needs its own explicit grant. SELECT only: no tool in this step writes a
-- tenants row (a future "promote to enterprise" admin tool would need its
-- own grant added here when it exists).
grant select on app.tenants to learn_mcp_step06_connector;
