-- Step 6: a least-privilege role for the Worker itself to connect as,
-- separate from the owner role (neondb_owner) that runs migrations and
-- seeding. Created with plain SQL, not the Neon Console/API/CLI role
-- picker: a role created that way joins neon_superuser, which carries
-- BYPASSRLS — exactly the one attribute this role must never have, since
-- the whole point of row-level security (0006_row_level_security.sql) is
-- that the Worker's own connection can never see past it, even if its own
-- code has a bug.
--
-- No password is set here deliberately: this file is committed, and a
-- literal password baked into a committed migration is itself a leaked
-- secret the moment it's pushed. The role is created LOGIN-capable but
-- password-less (unusable for password auth) until a separate, local-only
-- step sets one with `ALTER ROLE ... WITH PASSWORD` run directly — never
-- written to a file this repo tracks.
create role learn_mcp_step06_connector with login;

grant usage on schema app, staging to learn_mcp_step06_connector;

-- Business tables: read and write rows, but no schema changes.
grant select, insert, update, delete on all tables in schema app to learn_mcp_step06_connector;

-- Identity-column sequences need USAGE too, or an INSERT that relies on a
-- generated category_id/product_id/customer_id would fail with a
-- permission error despite the table grant above.
grant usage on all sequences in schema app to learn_mcp_step06_connector;

-- compare_designs (src/sales.ts) still reads the original flat spreadsheet
-- directly for its "before" side; nothing in this step writes to staging.*.
grant select on staging.flat_sales to learn_mcp_step06_connector;

-- Explicit, not just "never granted": makes the intent readable in the
-- schema itself, and survives even if a future migration does something
-- careless like `GRANT ALL`. TRUNCATE is specifically called out because
-- row-level security never applies to it (confirmed against the Postgres
-- docs: "operations that apply to the whole table, such as TRUNCATE ...
-- are not subject to row security") — REVOKE is the only guard that works.
revoke truncate on all tables in schema app from learn_mcp_step06_connector;
revoke create on schema app, staging from learn_mcp_step06_connector;
