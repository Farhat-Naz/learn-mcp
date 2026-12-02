-- Row-level security (book lessons 19.8/19.9): a second guard, enforced by
-- Postgres itself, behind the org_id filters every tool already writes in
-- application code. The point isn't that the application code is wrong —
-- it's that a query with a missing or wrong WHERE clause should still come
-- back empty, not leak another company's rows, even if every line of
-- TypeScript review missed the bug.
--
-- FORCE matters in general because an ordinary table owner bypasses every
-- policy by default unless FORCE is set. Checked directly against this
-- branch, though: Neon's neondb_owner role itself carries BYPASSRLS
-- (confirmed via `SELECT rolbypassrls FROM pg_roles`), and BYPASSRLS skips
-- row security unconditionally — FORCE has no effect on a role that already
-- has it. So FORCE here is correct defensive practice (it would matter the
-- moment any future role owns these tables without BYPASSRLS), but the
-- real, load-bearing guarantee for this step is that the connector role
-- (0005_connector_role.sql) was created with plain SQL specifically so it
-- never gets BYPASSRLS in the first place — confirmed with the same query,
-- and confirmed live that it sees zero rows with no tenant set.
--
-- Each policy covers every command (FOR ALL is the default when omitted):
-- USING controls which existing rows SELECT/UPDATE/DELETE can see or touch;
-- WITH CHECK controls what org_id an INSERT or UPDATE is allowed to write.
-- Both read the exact same expression, so a row can never be read under one
-- company's setting and written under another's. current_setting with
-- missing_ok=true returns NULL — not an error — when no transaction has
-- called set_config('app.tenant_id', ...) yet, and org_id = NULL is never
-- true in SQL, so a connection that forgets forTenant() entirely sees zero
-- rows from every table here, the same "fail closed" guarantee as the
-- staging/app design already documents for this setting.
alter table app.categories enable row level security;
alter table app.categories force row level security;
create policy tenant_isolation on app.categories
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table app.products enable row level security;
alter table app.products force row level security;
create policy tenant_isolation on app.products
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table app.customers enable row level security;
alter table app.customers force row level security;
create policy tenant_isolation on app.customers
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table app.orders enable row level security;
alter table app.orders force row level security;
create policy tenant_isolation on app.orders
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table app.order_items enable row level security;
alter table app.order_items force row level security;
create policy tenant_isolation on app.order_items
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));
