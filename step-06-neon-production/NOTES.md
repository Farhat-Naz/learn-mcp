# Step 06 notes

**Live `/mcp` URL:** https://learn-mcp-step-06.faronaz786.workers.dev/mcp

## Deployment

Deployed via `wrangler deploy`. Pre-deployment checks (all 4 bindings pointing only
at step-06's own resources, Hyperdrive on the production branch with caching
disabled, migrations 0001–0006 on production, secrets configured, typecheck, full
test suite, dry-run) all passed before deploying.

**One real bug found and fixed live, after deploying:** the freshly-provisioned D1
database (`learn-mcp-step-06-auth`) had never had its Better Auth schema migrations
applied — an oversight from when it was created. Every request that touched the
database (OAuth discovery, sign-up) threw "Database schema mismatch" until
`wrangler d1 migrations apply learn-mcp-step-06-auth --remote` was run.

## Live verification (real HTTP requests against the deployed Worker)

- `GET /login` → 200, real sign-in page.
- `POST /mcp` with no auth → 401, correct JSON-RPC error and `WWW-Authenticate` header.
- `GET /.well-known/oauth-protected-resource/mcp` → 200, correct `resource`/
  `authorization_servers` (after the D1 fix above).
- **Two real companies**, signed up and OAuth-authorized through the actual live
  HTTP flow (sign-up → explicit sign-in, since `src/auth.ts` sets `autoSignIn:
  false` on purpose → PKCE `/authorize` → `/token`), confirmed to get **distinct**
  organization ids.
- **`describe_schema`**: 200, returns all 6 tables (5 `app.*` + `staging.flat_sales`).
- **`list_orders`**: 200, correctly empty for both companies (neither has any
  seeded business data — see "What wasn't tested" below).
- **`get_sales_summary`**: 200, correctly empty, no error.
- **`create_order` validation path**: a nonexistent customer id and a nonexistent
  product id each correctly rejected with a clean, identical-shaped "not found in
  your company" message — no partial write, no stack trace leaked.
- Unauthenticated check repeated post-deploy: still 401.
- **Tenant isolation**: confirmed structurally (distinct org ids, each company's
  tools see only their own empty state) rather than by observing a prevented leak
  of real seeded data — see below for why.

### What wasn't tested, and why

A full create-a-real-order-then-prove-the-other-company-can't-see-it test needs at
least one customer and one product to exist first, and this step has no MCP tool
for creating those (by design — only `create_order` writes, and it requires them to
already exist). Seeding them directly would need a Neon credential, and rotating
any production credential was explicitly out of scope for this deployment step —
so this was deliberately left untested rather than worked around. The RLS/
`WITH CHECK`/fail-closed guarantees this would exercise were already verified
directly against the database on `step-06-dev` and the `step-06` branch itself
earlier (see the security-verification section below), just not through a live
`create_order` success path with real data.

### Test data cleanup

Two temporary OAuth clients and, across this whole debugging session, three more
from earlier failed/diagnostic attempts — all removed from D1
(`oauthClient`/`oauthClientResource`), along with all six test users, their
sessions, accounts, and personal organizations (`user`/`session`/`account`/
`organization`/`member`). Verified after cleanup: `user`, `organization`, `member`,
and `oauthClient` all show `0` rows in D1. **No business data was ever created** on
Neon during this testing (`create_order` was only exercised on its validation/
rejection path) — production row counts (`app.orders` 52, `app.order_items` 57)
confirmed unchanged before and after.

## What this step adds over step 5

- **Hyperdrive-ready driver.** Switched from `@neondatabase/serverless` (HTTP) to
  `pg`, matching Cloudflare's own Hyperdrive+Neon guide. `src/db.ts`'s `connect()`
  uses `env.HYPERDRIVE.connectionString` when a real Hyperdrive resource is bound,
  and falls back to `env.DATABASE_URL` for local dev (no real Hyperdrive resource
  exists yet — see "What's left" below).
- **Two Neon roles, both created by this step's own migrations, never the Console/
  API/CLI role picker** (that path joins `neon_superuser`, which carries
  `BYPASSRLS`):
  - `neondb_owner` — runs migrations and seeding only (`MIGRATION_DATABASE_URL`).
  - `learn_mcp_step06_connector` (`db/migrations/0005_connector_role.sql`) —
    `SELECT/INSERT/UPDATE/DELETE` on `app.*`, `SELECT` on `staging.flat_sales`,
    explicitly no schema-change rights, explicitly no `TRUNCATE`. This is what the
    Worker itself connects as (`DATABASE_URL`), and so what every tool-calling test
    exercises too.
- **Row-level security, forced** (`db/migrations/0006_row_level_security.sql`):
  every `app.*` table has `ENABLE`/`FORCE ROW LEVEL SECURITY` plus a
  `tenant_isolation` policy (`USING`/`WITH CHECK` on
  `org_id = current_setting('app.tenant_id', true)`).
- **`forTenant(env, orgId, fn)`** (`src/db.ts`): opens one transaction, sets
  `app.tenant_id` for that transaction only, runs `fn`, commits or rolls back. Every
  tool that touches `app.*` business data goes through it. `describe_schema` (reads
  only `pg_catalog`/`information_schema`) and the flat-sales side of
  `compare_designs` (no `org_id`, no RLS policy) correctly don't.
- **New tools** (`src/orders.ts`): `list_orders` (keyset/cursor pagination, filters
  on date range, customer name, product name), `get_sales_summary` (reuses
  `answer_business_question`'s own `monthly_revenue`/`top_products`/
  `top_customers` queries), `create_order` (transactional, copies the product's
  current price into `unit_price`, identical "not found" message whether a
  customer/product is missing or just belongs to another company).

## Security verification — done live, not just reasoned about

- **RLS fails closed.** Connected as the connector role with no `app.tenant_id`
  set: `SELECT COUNT(*) FROM app.orders` → `0`, even though 52 rows exist. Set the
  tenant to the demo company → `52`.
- **`TRUNCATE` is blocked** for the connector role (`permission denied for table
  orders`) — row-level security never covers `TRUNCATE`, so this has to be a plain
  `REVOKE`, confirmed present and effective.
- **`WITH CHECK` rejects a cross-tenant write directly at the database level** —
  `tests/tenant-isolation-matrix.test.ts` includes a test that sets one tenant and
  attempts to insert a row for a different `org_id`; it's rejected regardless of
  what application code intended.
- **Transaction rollback**: simulated a failure partway through a `create_order`-
  shaped transaction (one valid insert, then a thrown error) — confirmed zero rows
  left behind afterward (no partial order).
- **Two planted-bug/revert exercises, both reverted after:**
  - *Missing `WHERE org_id` filter* (`list_orders`'s real filter replaced with an
    always-true no-op): the data matrix test **still passed** — RLS alone
    prevented any cross-tenant leak despite the application-layer bug.
  - *Query run outside `forTenant`* (`list_orders` bypassing tenant-scoping
    entirely): the data matrix test **failed**, because the caller's own
    legitimate order vanished too (RLS's "fail closed" default — no tenant set
    means zero rows for everyone, not a leak, but a correctness break that's
    immediately detectable).
- **Audited and confirmed clean:** zero `SECURITY DEFINER` functions and zero
  views/materialized views exist in `app`/`staging` (nothing to exploit there);
  no row content (customer names, emails, product names) appears in any error
  message or log — only caller-supplied ids.
- **Real bugs this process actually caught** (not just a format exercise):
  `information_schema.table_constraints` turned out to have a stricter visibility
  rule than plain `SELECT` privilege, silently hiding `staging.flat_sales`'s
  primary key from `describe_schema` under the real connector role (fixed by
  reading `pg_constraint` directly); `pg` returns `date` columns as JS `Date`
  objects (not strings, unlike the old driver), which broke `list_orders`'s output
  schema until fixed; and testing was initially running as the **owner** role
  (which carries `BYPASSRLS`), silently defeating every RLS test until
  `DATABASE_URL`/`MIGRATION_DATABASE_URL` were split.

## Branches

- `step-05` → `step-06` (`br-raspy-sound-bdhdhpaq`, production for this step) → 
  `step-06-dev` (`br-old-bird-bdrykt6b`, all migrations/seeding/testing in this
  step happened here).
- `step-06` currently has only migrations `0001`–`0004` applied (verified directly:
  no connector role exists there yet, RLS is not enabled on any table yet). Row
  counts (52 orders, 57 order_items, 52 flat_sales) are the baseline that must stay
  unchanged once `0005`/`0006` are applied there too.

## ChatGPT testing status

**Not tested, honestly, by design — not fabricated.** ChatGPT's custom MCP
connector feature (Developer Mode/Plugins) requires a paid plan; this account is
on the free plan, which doesn't support it. Claude.ai/Claude Desktop testing is
the primary target per this step's own testing-targets list and is unaffected by
this limitation. No `chatgpt.png` screenshot exists and none will be fabricated;
if the account is ever upgraded, this section should be updated with a real test.

## What's left (needs separate approval per step; none done without it)

- Provision step-06 its own D1 database and KV namespace, and a fresh rate-limit
  `namespace_id` — `wrangler.jsonc` currently still points at **step-05's**
  resources (including its rate-limit id, `512060`), the same cross-step-sharing
  gap step-05 itself had to fix.
- Apply migrations `0005` and `0006` to the `step-06` production branch (currently
  only on `step-06-dev`).
- Create the real Cloudflare Hyperdrive resource, pointed at `step-06`'s connector
  role, with query caching disabled.
- Set Cloudflare secrets (`BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, and
  `DATABASE_URL` only if Hyperdrive isn't used) and deploy.
- Test in Claude.ai/Claude Desktop; add `claude.png`.
- Commit, push, tag `step-06-done`, and submit the form — all only after explicit,
  separate approval.
