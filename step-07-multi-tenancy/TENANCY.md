# Step 07: Tenancy decision record

**Status: Step 07 is fully built, migrated, deployed and live.** Prompts
2–5 are implemented (sections 1–5). Prompt 6 (SSO) is a design record only,
by explicit instruction — no identity provider configured, no SSO code
written (section 6). Prompt 7's cross-tenant suite is implemented
(section 7's original local-only report, superseded by section 8's results
once real resources existed). **Section 9 is the final record**: migrations
applied to both the shared and the dedicated enterprise Neon database,
least-privilege roles verified on both, the Worker deployed to
`https://learn-mcp-step-07.faronaz786.workers.dev`, and extensive live
verification against the real deployment — including direct proof that the
enterprise tier's writes land in a physically separate database. One real
bug (a timezone-dependent date off-by-one in `pg`'s own type parser) was
found and fixed. One real platform limitation (Cloudflare Workers Free
plan's CPU-time limit intermittently rejecting Better Auth's password
hashing) was found and documented, not worked around. Read section 9 first
for the current, authoritative state; sections 1–8 are the history of how
it got there.

## 1. Comparing the three isolation models

Grounded in [Neon's own multitenancy guide](https://neon.com/docs/guides/multitenancy)
(fetched directly for this record, not from memory) and book lessons 19.7, 19.9,
19.11, 19.12, 18.9, 18.10, 18.12 and 18.14.

| | **Shared schema + RLS** (pool) | **Schema per tenant** (bridge) | **Database/project per tenant** (silo) |
|---|---|---|---|
| **Isolation** | Logical only: every tenant's rows sit in the same tables, separated by `org_id` + a forced RLS policy (already built in step 6). A policy bug or a role that gains `BYPASSRLS` is a real, if unlikely, cross-tenant risk. | Stronger than shared tables (separate namespaces), but still one database, one role set, one set of connection limits — a bug in a cross-schema query or a misconfigured search_path can still cross tenants. | Complete: separate storage, separate compute, separate connection pool, separate credentials. Neon's own docs call this "complete data isolation." |
| **Cost** | Cheapest: one compute, one storage volume, scales with total traffic, not tenant count. | No cost advantage over shared tables *or* over per-tenant databases — Neon's docs explicitly say this doesn't reduce operational complexity or cost. Pays schema-management overhead for no isolation benefit. | Each inactive tenant project scales to zero compute (Neon: "practically free" when idle) — so cost scales with *active* tenants, not total tenants, but there is real operational overhead (below) and the Launch plan caps at 100 projects, Scale at 1,000. |
| **Migrations** | One migration run, one place — exactly what step 6 already does with `npm run db:migrate`. | Must run against every schema; Postgres has no native "apply to all schemas" primitive, so this needs the same kind of fan-out tooling as the per-project case for zero structural benefit. | Must run against every tenant's project/database — needs an explicit migration-runner script that loops over every tenant's Hyperdrive config (planned for prompt 4). Neon's reference architecture does this via Drizzle + GitHub Actions fanning out across projects. |
| **Noisy neighbours** | Worst: one tenant's heavy query load shares the same compute and connection pool as everyone else. Mitigated only by per-tenant application-level rate limiting (already in place, keyed by user; see the inventory below). | Same as shared schema — still one compute. | Best: each tenant project has its own dedicated compute, so (Neon's own wording) "a spike in usage for one tenant doesn't affect others." |
| **Backups / PITR** | One PITR timeline for everyone — restoring to undo one tenant's mistake risks reverting every other tenant's data too. | Same single PITR timeline as shared schema. | Independent PITR per tenant — restoring one tenant's project never touches another's. |
| **Compliance** | Hardest to satisfy a "my data must live in region X" or "must be physically isolated" requirement — everyone shares the same Postgres instance and region. | No improvement over shared schema for region/physical-isolation requirements. | Each project can be created in its own region, satisfying per-tenant regional-compliance requirements directly. |

**Two things Neon's own guide says explicitly, worth stating plainly since they
cut against the most common assumption:**

1. Neon does **not** recommend schema-per-tenant for SaaS applications "unless
   this is a design you're already experienced with" — it's extra operational
   complexity for none of the isolation benefit of a real per-tenant database.
   This step's outline mentions schema-per-tenant as the "bridge" option for
   completeness, but it is **not** a candidate for Stockroom's enterprise tier.
2. Neon explicitly says: **"We recommend setting up one project per user,
   rather than, for example, using a branch per customer."** A branch shares
   its parent's storage lineage and is Neon's own recommended mechanism for
   *dev/test* environments, not tenant isolation — so "the enterprise tier gets
   its own Neon branch" would not actually deliver the separate compute,
   independent PITR, or regional placement a dedicated tier is supposed to
   buy. **This matters directly for this step's own build prompts**, which
   say "create that dedicated database" without specifying branch vs. project
   — this record settles it: **a dedicated Neon *project*, not a branch.**

## 2. Decision

- **Shared schema with row-level security (pool) for most companies.** Already
  built in step 6 (`db/migrations/0006_row_level_security.sql`,
  `forTenant()` in `src/db.ts`). Cheapest, simplest to migrate, and the right
  default for Stockroom's many small distributors on the shared plan.
- **A dedicated Neon *project* (not a branch, not a schema) for the enterprise
  tier.** Matches Stockroom's ask directly ("one large retailer that insists
  on its own database and its own sign-in") and Neon's own stated best
  practice. The enterprise company's own Hyperdrive config points at its own
  project; the **same numbered migrations** (`db/migrations/0001`–`0006`, plus
  whatever this step adds) are applied there too, so the schema never drifts
  between tiers — only the isolation boundary differs.
- **Schema-per-tenant is rejected** for the reason above: no cost or
  operational advantage over either alternative, for weaker isolation than a
  dedicated project.
- A `tenants` table (`org_id`, `tier`, `database binding name`) and a tenant
  router (prompt 4) are what let tool code stay tier-agnostic — a tool never
  knows or cares whether `forTenant()` is talking to the shared database or an
  enterprise project; the router decides that once, per request.

## 3. Inventory: every place this server currently touches company data

Current state only (step 6's code, copied into this folder) — this is the
starting point prompt 3 onward changes, not a description of finished step 7
work.

### Tools

| Tool | File | Touches | Current scoping |
|---|---|---|---|
| `greet`, `get_time` | `src/index.ts` | Nothing | N/A — no tenant data at all |
| `list_notes`, `get_note`, `create_note`, `delete_note` | `src/index.ts` | Workers KV | `noteKey(scope.orgId, scope.userId, id)` — org *and* user prefix |
| `list_company_members` | `src/index.ts` | D1 (via Better Auth's adapter) | Filtered to `scope.orgId` explicitly in the query |
| `describe_schema` | `src/sales.ts` | Postgres catalog (`information_schema`/`pg_catalog`) | None needed — schema structure is identical for every tenant |
| `answer_business_question` | `src/sales.ts` | Neon `app.*` (shared tier) | `forTenant(env, scope.orgId, ...)` |
| `compare_designs` | `src/sales.ts` | Neon `staging.flat_sales` (no tenant) + `app.*` (demo org) | Flat side: no tenant (by design, pre-tenant data). Normalized side: `forTenant(env, DEMO_ORG_ID, ...)` — intentionally the fixed demo org, not the caller's, documented in that file |
| `list_orders`, `get_sales_summary`, `create_order` | `src/orders.ts` | Neon `app.*` | `forTenant(env, scope.orgId, ...)` |

### Resources and prompts

- `note://{id}` resource (`src/index.ts`): same `noteKey()` scoping as the note
  tools — a corrupted or missing note is indistinguishable from another
  tenant's note (both throw the identical `ResourceNotFoundError`).
- `summarize_notes` prompt (`src/index.ts`): carries no tenant data itself — it
  only tells the model to call the already-scoped note tools.

### KV

Every KV key is already tenant-scoped via `noteKey(orgId, userId, id)` =
`org:<orgId>:user:<userId>:note:<id>`. **Finding for this step**: there is no
company-*settings* KV entry yet — prompt 5 adds `get_company_settings`/
`update_company_settings` cached under `tenantKey(ctx, "settings")`
(`org:<orgId>:settings`), which doesn't exist yet and needs the `tenantKey()`
helper this step introduces.

### Logs

Exactly two `console.error` calls in the whole server today:
- `src/index.ts`, rate-limiter failure: logs the error object only, no row data.
- `src/tenant.ts`, `resolveMembership`'s multi-membership anomaly: logs
  `userId` only (an id, not row content) — safe, but see the finding below,
  since this exact log line is about to become load-bearing.

### Background work

**None exists yet.** Queues, Workflows, Durable Objects and Events arrive in
steps 11–15. This step's `tenantObjectName()` and `TenantEnvelope` helpers are
being built now specifically so every one of those later steps starts
tenant-aware instead of needing a retrofit.

### Rate limiting

`checkMcpRateLimit` (`src/index.ts`) keys `env.MCP_RATE_LIMITER.limit()` by
`userId` alone, not by org. Not a leak (a user belongs to exactly one company
today — see the finding just below), but worth tenant-scoping via a
`tenantKey()`-style key once a user can belong to more than one company, so an
enterprise tenant's limits can't be starved by noise from a different company
the same person happens to belong to.

### The finding that matters most for prompt 3

`resolveMembership` (`src/tenant.ts`) **assumes exactly one membership per
user** today, and fails closed (returns `null`) if it ever finds more than
one — logging the anomaly. That assumption is correct *right now* (nothing in
steps 4–6 lets a user join a second company), but it is exactly what prompt 3
has to change: a user who belongs to multiple companies needs the **active**
one resolved from their session (Better Auth's `session.activeOrganizationId`
column already exists in the D1 schema — `migrations/0001_better_auth_schema.sql`
— and is simply unused by this resolver today), not from "the one and only
membership row." The README's own design — "the user picks it when they
connect... no switch-company tool" — means `activeOrganizationId` is set once,
at connect time, and a token speaks for that one company for its whole life;
reconnecting is how a user who belongs to two companies works in the other
one. This record flags it; implementing it is prompt 3's job, not this one's.

## 4. Prompt 3: one tenant context per request — implementation

**How the active company is actually resolved — and why.** The finding in
section 3 was correct: nothing in Better Auth sets `session.
activeOrganizationId` automatically. Investigated three ways to get the
active company into every request before settling on one:

1. *Embed it as a custom claim on the OAuth access token itself*, via the
   OAuth provider's `customAccessTokenClaims` option (confirmed `mcp()`
   forwards unrecognized options straight through to `oauthProvider()`, so
   this was genuinely wireable). Rejected: that callback receives `user`,
   `scopes`, `resources`, `referenceId` — not the session, so there's no way
   inside it to know *which* of a user's sessions (multi-device) is the one
   that minted this token, without the same kind of heuristic as option 3
   below. Worse, it would make "which company" a value frozen at token
   issuance, inconsistent with this project's one established rule for
   every other part of the tenant context (membership, role): re-check the
   database every request, never trust something captured earlier.
2. *Look up the access token's own `sessionId`* (the `oauthAccessToken`
   table does have one). Rejected: would need looking up the raw bearer
   token in D1 by exact string match, a different and less-examined trust
   boundary than this project's existing patterns, for no clear benefit
   over option 3.
3. **Read the user's own most-recently-touched session's
   `activeOrganizationId` fresh from D1 on every request — the one
   implemented.** Consistent with how membership and role already work
   here (AGENTS.md: re-checked live, every request, never cached), and
   needs no new OAuth-provider plumbing. Known limitation, stated plainly:
   if a user has two genuinely concurrent sessions (two browser tabs, two
   devices) with different active companies, "most recently touched" is a
   heuristic, not a guarantee of picking the exact session behind a given
   token. Acceptable for this step's one-company-per-user-today model; worth
   revisiting if multi-session-same-user-different-company ever becomes a
   real scenario.

Since nothing ever calls `setActiveOrganization` in this app, a brand-new
hook — `setActiveOrganizationForSoleMembership` (`src/auth.ts`), wired into
`databaseHooks.session.create.before` — automatically fills in
`activeOrganizationId` for a user who has exactly one membership (today's
only case), the moment their session is created. A future user with more
than one membership gets no automatic choice; they must set it explicitly
before reconnecting (prompt 5's job), and `resolveTenantContext` fails
closed rather than guessing if they never do.

**Files changed:**
- `src/auth.ts` — added `setActiveOrganizationForSoleMembership`; wired it
  into `databaseHooks.session.create.before`; widened `OrgCapableAuth`'s
  adapter type to include `findMany` (both hooks now share one type).
- `src/tenant.ts` — rewritten. `resolveMembership` replaced by
  `resolveTenantContext(env, userId): Promise<TenantContext | null>`
  (`{ orgId, userId, role, tier }`, `tier` hardcoded `"shared"` until
  prompt 4). Added `tenantKey(ctx, ...parts)`, `tenantObjectName(ctx)`,
  and the `TenantEnvelope` type.
- `src/index.ts` — removed the local `CallerScope` type and inline
  membership lookup; `resolveCallerScope(ctx)` is now a thin wrapper
  calling `resolveTenantContext`. No call site elsewhere needed to change
  (same function, same signature, just a richer return type).
- `src/sales.ts`, `src/orders.ts` — removed their own duplicate
  `CallerScope` type; now import `TenantContext` from `./tenant`.
- `tests/tenant-context.test.ts` — new; replaces the deleted
  `tests/tenant-membership-resolver.test.ts`. 13 tests: primary path
  (auto-set active org, resolves correctly, removed member fails closed,
  demoted admin reflected immediately, a session naming a company the user
  isn't a member of fails closed rather than falling back to a different
  one), legacy fallback path (no active org recorded — resolves by sole
  membership; more than one membership with no active org fails closed),
  `tenantKey`/`tenantObjectName` unit tests, and the "no tool accepts an
  injected org/user id" integration test.
- `tests/list-company-members.test.ts`, `tests/notes-list-text.test.ts`,
  `tests/notes-malformed.test.ts`, `tests/notes-tenant-isolation.test.ts`,
  `tests/tenant-isolation-matrix.test.ts` — updated to call
  `resolveTenantContext` instead of the removed `resolveMembership`
  (mechanical rename; one test's stale assertion shape fixed to match the
  richer return type — see "real issues found" below).
- `tests/helpers/authenticated-mcp-client.ts` — **deliberately left
  unchanged.** Its test-only auth instance uses `autoSignIn: true` (its
  sign-up call returns a session cookie directly, which many existing tests
  depend on); adding the new session hook there without also restructuring
  it to `autoSignIn: false` + an explicit sign-in call would just be a
  silent no-op (the same ordering hazard described below), and making that
  structural change risks every other test that already depends on this
  helper's current behavior. Every test that goes through this helper
  still gets a correct answer via `resolveTenantContext`'s legacy-fallback
  path — identical to the primary path for every single-membership user,
  which is 100% of current scenarios.

**Real issues found and fixed while implementing, not just claimed fixed:**
1. **A genuine hook-ordering race**, caught by my own first test run, not
   reasoned about in advance: with Better Auth's `autoSignIn` left at its
   default (`true`), `signUpEmail` creates the user's first session
   *before* `databaseHooks.user.create.after`'s queued hook has created
   their personal organization — so `session.create.before` found zero
   memberships and set nothing. Confirmed this is exactly why production's
   own `createAuth()` already sets `autoSignIn: false` (sign-up, then a
   separate explicit sign-in) — the fix was changing the *test* to
   faithfully reproduce that same two-step flow, not any change to
   production code.
2. One test (`list-company-members.test.ts`) asserted the old
   `{ orgId, role }` shape against the new resolver's richer
   `{ orgId, userId, role, tier }` return value — fixed the assertion, not
   the implementation (the actual resolved values were already correct).

**Test results:**
- `tsc`: exit 0.
- `tests/tenant-context.test.ts`: **11/11 pass** (all of resolveTenantContext's
  primary/fallback/negative paths, `tenantKey`/`tenantObjectName`, and the
  injected-id negative test).
- Full suite: **16/18 test files, 62/69 tests pass.** The 2 failing files
  (`tests/sales-tools.test.ts`, `tests/tenant-isolation-matrix.test.ts`) are
  unrelated to this prompt's changes — they need a real Neon connection, and
  `step-07-multi-tenancy/` has no Neon branch or Hyperdrive of its own yet
  (`wrangler.jsonc` still points at step-06's). Expected and out of scope
  here: creating that is its own, separately-approved task, same as every
  prior step.
- `wrangler deploy --dry-run`: bundles cleanly (4927.57 KiB).

**Unresolved, flagged for a future prompt, not fixed here:**
- The "most recently touched session" heuristic for picking which session's
  `activeOrganizationId` applies (see option 3 above) — fine for today's
  one-company-per-user model, worth revisiting once a user can genuinely
  hold two different active companies across concurrent sessions.
- `tests/helpers/authenticated-mcp-client.ts` only exercises the
  legacy-fallback resolution path, never the primary (session-based) one —
  correct today, but a gap if a future test needs to simulate a user
  actively switching between two companies through this shared helper.
- No application code in this prompt enforces anything with `role` beyond
  what `list_company_members` (step 6) already did — prompt 5's
  `update_company_settings`/`invite_member`/`remove_member` are what give
  `role` more to do.

## 5. Prompts 4 and 5: tenant router, company settings, membership —
   implementation

Built entirely inside `step-07-multi-tenancy/`, with no external resource
created (no enterprise Neon project, no dedicated Hyperdrive binding, no
production migration, no secret, no deploy — all explicitly withheld by
this task), no commit, and no push.

### Prompt 4: tenant router

- `db/migrations/0007_tenants_table.sql` — `app.tenants (org_id primary key,
  tier check ('shared'|'enterprise'), database_binding)`, RLS
  enabled+forced+a `tenant_isolation` policy (same shape as every other
  `app.*` table), plus its own explicit `GRANT SELECT` to
  `learn_mcp_step06_connector` — a table created after
  `0005_connector_role.sql`'s blanket grant needs one of its own, since that
  grant only covered tables that existed at the time it ran.
- `src/tenant-router.ts` — the router itself, split deliberately into pure
  decision functions and DB-dependent glue so the pure half is unit-testable
  with no network at all:
  - `routeFromTenantRow(row)` — no row, or `tier: 'shared'` → `{ tier:
    "shared" }`; `tier: 'enterprise'` → `{ tier: "enterprise",
    databaseBinding }`, or throws if an enterprise row is missing its
    binding name (fails loudly, never silently falls back to shared).
  - `pickConnectionSource(env, route)` — shared picks
    `env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL`; enterprise
    reaches `env[route.databaseBinding]` dynamically (safe here because
    `databaseBinding` only ever comes from the `app.tenants` row, never a
    tool argument) and throws clearly, never silently falling back to the
    shared connection, if that binding isn't actually configured on this
    Worker.
  - `resolveTenantRoute(env, orgId)` / `forTenantRouted(env, orgId, fn)` —
    the DB-dependent half: looks up the tenant's row (itself read through
    `forTenant()`, so even this lookup is RLS-scoped) and runs `fn` against
    whichever database the route names, inside the same `app.tenant_id`
    transaction discipline as every other query in this project
    (`runTenantTransaction`, extracted from `src/db.ts`'s old `forTenant()`
    body so the router and the shared-tier path share it instead of each
    reimplementing BEGIN/set_config/COMMIT).
- `src/sales.ts` and `src/orders.ts` — every business-data call site
  (`answer_business_question`, `compare_designs`'s normalized side,
  `list_orders`, `get_sales_summary`, `create_order`) switched from
  `forTenant` to `forTenantRouted`, with identical arguments and zero other
  changes — this is the literal proof that "no tool code knows which tier
  it is using": the router decision happens entirely inside
  `forTenantRouted`, never visible to a tool handler.
- `scripts/migrate.ts` — added `--targets ENV_VAR_1,ENV_VAR_2,...` (default:
  `MIGRATION_DATABASE_URL` alone), so the same numbered migrations can be
  applied to the shared database and any number of enterprise tenant
  databases by name, satisfying "add an npm script that runs migrations
  across every tenant database" without yet having a second real database
  to point it at.
- `tests/tenant-router.test.ts` — 9 unit tests against
  `routeFromTenantRow`/`pickConnectionSource` using plain fake `Env` objects
  (`as unknown as Env`), not a mocking framework and no network: no row →
  shared; explicit shared row; enterprise row with its binding; enterprise
  row missing a binding (throws); shared picks Hyperdrive over
  `DATABASE_URL` when both exist, and falls back to `DATABASE_URL` when
  Hyperdrive isn't configured; enterprise picks its own named binding, not
  the shared one; a missing enterprise binding fails clearly, and —
  explicitly — never silently falls back to the shared connection string
  instead. **9/9 pass, no Neon needed.**

### Prompt 5: company management

- `db/migrations/0008_company_settings.sql` — `app.company_settings
  (org_id primary key, currency default 'USD', fiscal_year_start default
  '2026-01-01', sales_threshold default 0, updated_at)`, same RLS shape and
  explicit grant as 0007.
- `src/company.ts` — five tools, registered in `src/index.ts` alongside
  `registerSalesTools`/`registerOrderTools`:
  - `list_my_companies` — every company the caller belongs to, with role
    and which one is currently active. Deliberately does **not** gate on
    `resolveCallerScope`: a user with more than one membership and no
    resolvable active company (exactly the ambiguous state this tool exists
    to let them escape) would otherwise be denied the one tool that could
    help them. "Active" is the company `resolveTenantContext` would
    actually resolve right now, not a raw session column, so a
    sole-membership user with no active-company row yet (today's
    legacy-fallback path) is still correctly shown as active, while a
    genuinely ambiguous user shows no company as active — telling them to
    pick one via `/switch-company`.
  - `get_company_settings` — any member can read. Checks Workers KV first
    under `tenantKey(ctx, "settings")`; on a miss, reads (and, on a brand
    new company, creates with the schema's own defaults via `INSERT ... ON
    CONFLICT DO NOTHING` plus a re-select to cover the concurrent-first-read
    race) the row in Neon through `forTenantRouted`, then populates the
    cache.
  - `update_company_settings` — admin-only (plain 403-style text error for
    a member, checked *before* any Neon connection is opened — see the test
    note below), currency/fiscal year start/sales threshold, at least one
    field required. Reads the existing row first so an unspecified field
    keeps its current value (never writes an accidental `NULL` over a
    `NOT NULL` column), upserts, and only clears the KV cache **after** the
    write has committed — never before, and never on a failed write.
  - `invite_member` — admin-only. Looks up the invitee by email via the
    same generic adapter `ensurePersonalOrganization`/
    `list_company_members` already use (no email-sending transport exists
    in this project, so the invitee must already have an account — the
    tool says so in its own error message rather than pretending to send an
    invitation). Fails clearly for an unknown email or an email that's
    already a member; otherwise creates the `member` row directly.
  - `remove_member` — admin-only. Deletes the `member` row directly. No
    separate session cleanup is needed to make removal take effect
    immediately: `resolveTenantContext` already fails closed the instant a
    session's `activeOrganizationId` names a company the user has no
    membership row for, which is exactly the state this delete just
    created — confirmed by an actual test (below), not just asserted.
  - All three writes (`update_company_settings`, `invite_member`,
    `remove_member`) use the organization plugin's generic adapter
    directly, the same choice already made for `list_company_members` and
    `ensurePersonalOrganization`/`switchActiveOrganization` in `src/auth.ts`
    — confirmed from Better Auth's own source that `removeMember`'s HTTP
    route requires a real session (`orgSessionMiddleware`), which an MCP
    call authenticated by a bearer token alone never has.
- `src/tenant.ts` — added `resolveCallerUserId(ctx)`, the bare verified
  userId extracted the same way `resolveCallerScope` already does in
  `src/index.ts`, exported specifically for `list_my_companies`'s
  deliberate choice not to require a resolvable scope.
- `src/auth.ts` — `switchActiveOrganization(auth, userId, organizationId)`
  (added in the same work that produced this prompt's test suite):
  re-verifies membership itself, never trusts the caller; updates every
  session row the user currently has, not just one.
- `src/pages.ts` / `src/index.ts` — `/switch-company`, a session-cookie
  (browser), not bearer-token (MCP), route: GET lists the signed-in user's
  own companies and lets them pick one; POST re-verifies membership inside
  `switchActiveOrganization` and sets it. This is the "reconnect with the
  selected active organization" prompt 5 asks for — switching is something
  a human does in a browser between MCP connections, never a tool call,
  because a token speaks for one company for its whole life (this project's
  existing rule, carried over unchanged from the inventory in section 3).
- **A real bug found and fixed while implementing, not just claimed
  fixed:** `export default { fetch(request, env, ctx) { ... } }` in
  `src/index.ts` was missing the `async` keyword even though the
  `/switch-company` branch added this prompt calls `await
  auth.api.getSession(...)` directly inside it — `tsc` caught this
  immediately once the branch was added; fixed by adding `async`.
- **A second issue fixed on inspection, not reported by a test:**
  `renderSwitchCompanyPage` (`src/pages.ts`) spliced each company's name
  into an inline `<script>` block via plain string replacement. A company
  name containing a literal `</script>` could have broken out of that
  block. Fixed by escaping `</` to `<\/` in the JSON before splicing it in
  — the standard, framework-free way to embed JSON safely inside an inline
  `<script>` element. Low real-world risk today (a user can currently only
  ever see their own companies' names, mostly self-chosen at signup), but
  worth fixing on sight per this project's own security rule, not worth
  leaving for a future prompt to rediscover.

**Test results:**
- `tsc`: exit 0.
- `wrangler deploy --dry-run`: bundles cleanly (4946.98 KiB).
- `tests/tenant-router.test.ts`: **9/9 pass**, no Neon needed (see above).
- `tests/company-tools.test.ts` (new, 17 tests): **16/17 pass without any
  real Neon connection** — `list_my_companies` (all 3 scenarios, including
  the ambiguous-then-resolved-by-switch case), `invite_member` (all 4
  scenarios), `remove_member` (all 4 scenarios, including the
  "loses access on their very next call, same already-issued token, no
  reconnect" proof), both `switchActiveOrganization` scenarios, and —
  genuinely requiring no Neon connection because the check runs before any
  database call — `update_company_settings`'s non-admin denial, its
  "provide at least one field" validation, and `get_company_settings`'s
  pure-KV-cache-hit path (seeded directly into KV, returned without ever
  reaching Neon — verified by seeding values Neon's own defaults could
  never produce). **1/17 fails for a reason unrelated to this prompt's own
  code:** the full default-settings-then-update-then-reread round trip,
  which genuinely needs `app.company_settings` to exist on a real,
  reachable Neon database — this step's `.dev.vars` still holds only
  placeholder connection strings (no step-07 Neon branch's real credentials
  have been written there), so every attempt at a real `pg` connection
  fails. **This is the exact same, already-known blocking reason
  `tests/sales-tools.test.ts` (5/5 fail) and
  `tests/tenant-isolation-matrix.test.ts` (2/2 fail) were already failing
  for before this prompt's work began** — confirmed by running them again
  in this same session and seeing the identical failure shape, not assumed.
- Full suite: **17/20 test files pass, 87/95 tests pass.** The 3 failing
  files are exactly the three named above, all for the one reason: no real
  Neon connection is configured for `step-07-multi-tenancy/` yet. No other
  regression anywhere else in the suite.

**Unresolved, flagged for a future prompt, not fixed here:**
- **The enterprise-tier path through the router
  (`pickConnectionSource`'s `"enterprise"` branch, `forTenantRouted`
  actually opening a second database) has no end-to-end test against a
  real second database**, because creating one (a Neon project, a
  Cloudflare Hyperdrive resource) was explicitly out of scope for this
  task. Its pure *decision* logic is fully unit-tested (9/9,
  `tenant-router.test.ts`); what's unverified is only the real network path
  once an actual enterprise tenant exists. This is the next thing to prove
  once a maintainer explicitly approves creating that dedicated Neon
  project.
- **~~The full cross-tenant data matrix was not extended to cover
  `app.tenants` or `app.company_settings`.~~ Done in prompt 7** — see
  section 7 below (`tests/tenancy/cross-tenant-data.test.ts`'s own
  "RLS blocks cross-tenant rows even with the application's own WHERE
  org_id filter removed" suite covers both tables directly, not just
  through a tool).
- **~~No "last admin" protection in `remove_member`.~~ Done in prompt 7** —
  see section 7 below.
- **`invite_member` cannot invite someone who doesn't have an account
  yet** — there is still no email-sending transport anywhere in this
  project (the same gap `src/auth.ts` already documents for
  `requireEmailVerification`). The tool says so plainly in its own error
  message rather than papering over it. **Still true after prompt 7** — see
  section 7's own dedicated note on this, since the task asked for it to be
  called out clearly a second time, not just left in prompt 5's report.

## 6. Prompt 6: per-company SSO — design record only

**No identity provider was configured, no `@better-auth/sso` dependency was
added, and no SSO code was written.** This task explicitly said SSO is
optional and said not to configure a real identity provider, so this
section is the complete deliverable for prompt 6 — a design record, not an
implementation, grounded in the plugin's own published docs (fetched
directly this session: `https://www.better-auth.com/docs/plugins/sso` and
`https://www.better-auth.com/docs/plugins/sso/provisioning`), not assumed
from memory.

### What `@better-auth/sso` actually is, and what it would take to turn this on

- It is a **separate package** (`@better-auth/sso`), not part of
  `better-auth`'s own bundled `plugins` entry point this project already
  imports from — confirmed directly (`better-auth/plugins` has no `sso`
  export; `node_modules/@better-auth/` has no `sso` directory either).
  Adding it means `npm install @better-auth/sso`, composing
  `sso()` into `createAuth()`'s `plugins` array (`src/auth.ts`) alongside
  the existing `jwt()`, `mcp()` and `organization()`, and running a schema
  migration (`npx auth migrate`/`generate`, or a hand-written SQL migration
  in this project's own style) to add the `ssoProvider` table.
- **Linking one company's OIDC provider to its organization** — exactly
  prompt 6's own wording — is a first-class, documented capability:
  registering a provider (`auth.api.registerSSOProvider({ body, headers })`,
  or the client's `authClient.sso.register(...)` → `POST /sso/register`)
  accepts an `organizationId` in the body. The docs' own example is
  `organizationId: "org_acme"`. The registering caller must already be a
  member of that organization, and — with the organization plugin composed,
  which this project already does — must be `owner` or `admin` in it (a
  plain `member` gets 403). Once linked, signing in with
  `authClient.signIn.sso({ organizationSlug: "acme", callbackURL })` (or
  `auth.api.signInSSO`) routes to that company's own provider.
- **Organization provisioning** (the plugin's own term) is what makes
  "staff who sign in through it land in that company with the member
  role" — prompt 6's exact requirement — work automatically:
  `sso({ organizationProvisioning: { defaultRole: "member", getRole? } })`
  joins a newly-provisioned SSO user to the provider's linked organization
  with that role the moment they first sign in through it, with **no**
  separate `invite_member` call needed. This needs the organization plugin
  composed (already true here) — the docs say so explicitly.
- **Required, not optional, before any of this can work at all on this
  project's own OIDC discovery path:** the IdP's own origin must be listed
  in Better Auth's app-wide `trustedOrigins`, or discovery fails with
  `discovery_untrusted_origin`. The alternative the docs name is
  `skipDiscovery: true` with every OIDC endpoint supplied by hand instead
  of discovered.
- **Identity, not email, is the join key**: an SSO sign-in is matched by
  `(providerId, OIDC sub or SAML NameID)`, never by email alone. A brand
  new identity with an email that matches an *existing* local account is
  only linked to it under specific, named conditions (a `resolveUser` hook
  returning `{ action: "link", ... }`, or — the automatic path — the
  provider's domain is verified, the email's domain matches it, and the
  existing account's email is itself already verified). Otherwise the
  sign-in fails outright with `account not linked` rather than silently
  creating a second identity for the same person, or silently merging into
  the wrong one.

### How this differs from step 4's own OAuth/DCR setup

Step 4's setup (`mcp()` + `allowDynamicClientRegistration` +
`allowUnauthenticatedClientRegistration`, `src/auth.ts`) authenticates an
**MCP client** (Claude, ChatGPT, MCP Inspector) against **this server's
own** Better Auth instance, using the username/password `/login` and
`/signup` pages this step's earlier prompts already built — every user who
signs up that way gets their own brand-new personal organization
(`ensurePersonalOrganization`). SSO is the opposite direction and a
different actor: it lets a **company's own external identity provider**
(their Okta, their Entra ID tenant, whatever OIDC/SAML IdP the enterprise
customer already runs for its staff) authenticate a **human**, who then
lands inside a company that **already exists** on this server — never a
fresh personal org of their own. The two are not mutually exclusive and
solve different problems: step 4's flow is "how does an MCP client get a
token from this server," answered once per client connection; SSO is "how
does a staff member of one specific enterprise customer prove who they are
without ever typing a password into this server at all," answered once per
human sign-in. A company can exist, and be fully usable through every tool
in this step, with zero SSO configured — SSO is additive, not a
replacement for anything step 4 or this step already built.

### What happens when someone belongs to two companies

Nothing about SSO changes this project's own already-established answer
(section 4, `src/tenant.ts`): membership is additive, and **which company
is active is decided by the session row, re-verified fresh on every
request, never by how the user most recently authenticated.** Concretely,
for a user who is already a `member` of company X (signed up the ordinary
way or provisioned there by an earlier SSO sign-in) and then signs in
through company Y's own linked SSO provider for the first time:

- Organization provisioning adds them to company Y with the configured
  role (default `member`) — it does not touch, remove, or demote their
  existing membership in company X. They now have two memberships, exactly
  the same shape this step's `invite_member` (section 5) already produces,
  and exactly the same ambiguity `resolveTenantContext` already handles:
  without an explicit active company recorded for the session this
  particular sign-in created, a tool call through it fails closed, not
  guesses — proven generically (not SSO-specifically) by
  `tests/tenancy/membership-and-switching.test.ts`'s "marks no company
  active while ambiguous" coverage, section 7 below, which is the exact
  same code path an SSO-provisioned second membership would hit.
- `list_my_companies` (section 5) would show both X and Y, with a role for
  each, the moment this is real — no code change is anticipated there:
  it already lists every membership a user has, regardless of how each one
  was created.
- The Better Auth SSO docs themselves do not say anything about this
  specific scenario (a user already in one organization, newly provisioned
  into a second via SSO) — this section's answer is derived directly from
  reading this project's own `resolveTenantContext`/`switchActiveOrganization`
  code, not from anything the plugin's docs assert about it.

### Remaining work before this could actually be turned on

1. `npm install @better-auth/sso`; compose `sso()` in `src/auth.ts`'s
   `plugins` array; add the `ssoProvider` table via a migration.
2. Add the IdP's real origin to `trustedOrigins` (or configure
   `skipDiscovery: true` with hand-supplied endpoints) — a configuration
   decision that needs a real IdP to test against, which this task was
   explicitly told not to set up.
3. Decide and implement how a company's admin actually calls
   `registerSSOProvider` — today there is no tool or page for it; the
   natural shape, consistent with every other admin-only action in this
   step, would be a new admin-only MCP tool (e.g. `register_sso_provider`)
   or a small `/sso-setup` browser page in `src/pages.ts`'s style, calling
   `auth.api.registerSSOProvider` with `organizationId: scope.orgId` after
   the same `scope.role === "admin"` check every other admin tool in
   `src/company.ts` already uses.
4. Configure `organizationProvisioning: { defaultRole: "member" }` to match
   prompt 6's exact requirement, and confirm (once a real IdP exists to
   test against) that a freshly-provisioned SSO user really does land with
   `role: "member"`, not `"admin"`.
5. Decide whether `resolveUser` is needed for this project's own account-
   linking policy, given the existing email/password sign-up path already
   in production — unresolved here, deliberately, since it is a real
   security decision (the docs' own warning about the deprecated
   `trustEmailVerified` path enabling account takeover makes clear this
   is not a default to pick casually) and not something to decide without
   a maintainer.

## 7. Prompt 7: cross-tenant isolation suite (`tests/tenancy/`)

Three new files, split by what each one needs to run, exactly like every
other test file added in this step:

- **`tests/tenancy/membership-and-switching.test.ts`** (11 tests) — needs
  only D1 and KV, no Neon. Covers: a removed member denied on their very
  next call across multiple gated tools, not just one; a demoted admin
  denied admin-only tools on their very next call with no removal
  involved; `switchActiveOrganization` refusing a company the user isn't a
  member of and leaving their session unchanged; the real `/switch-company`
  HTTP route refusing the same way for a genuine signed-in browser session
  (not just the bare function); a session's `activeOrganizationId` forged
  directly in D1 (bypassing `switchActiveOrganization` entirely) still
  failing closed on the next resolve; `list_my_companies`,
  `list_company_members`, `invite_member` and `remove_member` each proven
  to ignore an injected `orgId`/`userId`/`organizationId` tool argument
  (none of these tools declare such a field in their `inputSchema`, so this
  simulates a client that tries to smuggle one past validation anyway —
  every one of them still only ever acts on the real, resolved caller);
  and the new last-admin protection (below), both the refusal and the
  "a second admin exists, so removal is allowed" positive case. **11/11
  pass.**
- **`tests/tenancy/kv-and-resources.test.ts`** (3 tests) — needs only KV,
  no Neon. `tests/notes-tenant-isolation.test.ts` (already existing, from
  an earlier prompt) already proves company B can't read, list or delete
  company A's notes by guessing a real ID; this file adds the angle that
  wasn't yet covered anywhere: a **destructive** cross-tenant attempt
  (`delete_note` on a real victim note ID) is not just denied but leaves
  the victim's data completely unchanged afterward, confirmed by reading
  it back as the victim; and the settings cache under
  `tenantKey(ctx, "settings")` is proven, by seeding both companies' real
  KV cache entries directly and reading each back through the real tool,
  to never cross between them — including when an injected
  `organizationId` tool argument tries to redirect which one is read.
  **3/3 pass.**
- **`tests/tenancy/cross-tenant-data.test.ts`** (5 tests) — needs a real
  Neon connection for every single test in the file (there is no cache-hit
  shortcut for any of these, unlike `get_company_settings`'s own tests
  elsewhere). Covers: guessed order IDs and a real-but-foreign
  `customerId`/`productId` through the actual `list_orders`,
  `get_sales_summary` and `create_order` tools; RLS blocking a **raw SELECT
  with no WHERE clause at all** — not just "the application's filter still
  works," but literally deleting the application's own filtering and
  proving the database itself still refuses the other company's rows —
  against **all three** of `app.orders`, `app.company_settings` **and**
  `app.tenants` (the extension this step's own prompt 5 report had flagged
  as still missing); and the enterprise/dedicated-tier router path
  (`forTenantRouted`'s `"enterprise"` branch, `src/tenant-router.ts`)
  exercised against real Postgres I/O, not just the pure, mocked unit tests
  in `tests/tenant-router.test.ts`. **0/5 ran successfully** — every one
  failed with a real network-level `pg` connection error (`Connection
  terminated unexpectedly` / `proxy request failed, cannot connect to the
  specified address`), the identical failure shape already seen in
  `tests/sales-tools.test.ts` and `tests/tenant-isolation-matrix.test.ts`
  before this task began. **This is not a bug in these new tests or in the
  application code** — `step-07-multi-tenancy/.dev.vars` still holds only
  placeholder Neon connection strings (no step-07 Neon branch's real
  credentials have been written there, consistent with this task's own
  "do not create external resources" instruction), so no real `pg`
  connection can succeed at all right now, for any test in this project.

  **A genuine, non-obvious finding from writing this file, not assumed in
  advance:** seeding a row into `app.tenants` directly as the Worker's own
  least-privilege connector role (what `forTenant`/`env.DATABASE_URL`
  normally connects as) is not actually possible —
  `db/migrations/0007_tenants_table.sql` grants that role only `SELECT` on
  `app.tenants`, never `INSERT`/`UPDATE`/`DELETE`. This is correct, not a
  bug to fix: provisioning which tier a company is on is an operator
  action, the same category as running a migration, not something the
  Worker should ever be able to do to its own configuration at runtime —
  so this test file's own `seedTenantRow` helper connects as the **owner**
  role (`env.MIGRATION_DATABASE_URL`) instead, through the same
  `runTenantTransaction` helper every other tenant-scoped write in this
  project already uses (needed even for the owner role, because
  `app.tenants`' `FORCE ROW LEVEL SECURITY` applies to the table owner too
  — without first setting `app.tenant_id` in the same transaction, even the
  owner's own `INSERT` fails its `WITH CHECK`). **No production tool or
  script anywhere in this project currently provisions an `app.tenants`
  row for a new enterprise tenant** — that remains a genuine gap, flagged
  here rather than silently worked around, and is the natural next thing
  to build once a real second Neon project exists to provision one for.

  **Also genuinely unverified, flagged plainly rather than implied by a
  passing test:** the "dedicated tier" test in this file points the
  enterprise tenant's named binding at the **same physical Neon database**
  the shared tier already uses, under a second property name on a
  locally-constructed test-only `Env` object — not a second real Neon
  project or Cloudflare Hyperdrive resource, both explicitly out of scope
  for this task. Even if this test had run successfully, it would only
  prove the **router's own code path** (choosing a named binding instead
  of `env.HYPERDRIVE`) and RLS together against real Postgres I/O — never
  the physical separation (independent compute, independent PITR,
  independent region) that is the entire point of giving the enterprise
  tier its own Neon project in the first place (section 1's own comparison
  table). That remains unverified end-to-end, exactly as prompt 4's report
  already said, and still needs a maintainer to explicitly approve
  creating a real second Neon project before it can be closed out.

### Local bugs fixed because this suite's design required it, before any test could even be written

- **Added last-admin protection to `remove_member`** (`src/company.ts`):
  before this task, an admin could remove themselves (or any other admin),
  leaving a company with zero admins and therefore no way for anyone to
  ever use `update_company_settings`, `invite_member` or `remove_member`
  again — a company a malicious or confused admin's single tool call could
  permanently lock everyone else out of administering. Fixed by counting
  the company's current admins (a plain `member`-model query, same adapter
  every other check in this file already uses) before a removal that would
  drop a target who is themselves an admin, and refusing with a clear
  error (`Cannot remove ${email} — they are your company's last remaining
  admin.`) when they're the only one. Checked by counting admins, not by
  comparing the target to the caller, so this also stops one admin from
  removing a *different* admin who happens to be the last one, not only
  from removing themselves. Covered by both the refusal and the
  "a second admin exists" positive case in
  `tests/tenancy/membership-and-switching.test.ts` (both pass).
- **No other local implementation bug was found while building this
  suite.** Every other assertion that could actually run (anything not
  blocked by the missing Neon connection) passed on the first real run
  reported below, not after a fix — the two implementation changes made
  this prompt are the last-admin protection above and the test-helper
  addition (`getAuthenticatedBrowserSession`/`workerFetch` export,
  `tests/helpers/authenticated-mcp-client.ts`) needed to exercise the real
  `/switch-company` HTTP route with a genuine cookie-authenticated session
  rather than only the bare `switchActiveOrganization` function.

### Exact test results (this session, this environment)

- `tsc`: **exit 0.**
- `wrangler deploy --dry-run`: **bundles cleanly** (4947.55 KiB / gzip
  822.89 KiB) — same four bindings as before (`NOTES`, `DB`, `HYPERDRIVE`,
  `MCP_RATE_LIMITER`), nothing added, since this task created no new
  binding or resource.
- `npm test` (full suite, this session): **19 of 23 test files pass; 101 of
  114 individual tests pass.** The 4 failing files, 13 failing tests, are:
  - `tests/sales-tools.test.ts` — 5/5 fail (pre-existing before this task).
  - `tests/tenant-isolation-matrix.test.ts` — 2/2 fail (pre-existing before
    this task).
  - `tests/company-tools.test.ts` — 1/17 fail (pre-existing from this
    step's own prompt 5 work, this session).
  - `tests/tenancy/cross-tenant-data.test.ts` — 5/5 fail (new this
    session).
  - **Every one of these 13 failures is the identical root cause**: no
    real Neon connection is configured for `step-07-multi-tenancy/` yet.
    None is a logic error in this project's own code or in any test's own
    assertions — confirmed by inspecting each failure's actual error
    (either an `isError: true` a tool's own code returns after a failed
    `pg` connection, or, for the three raw-`pg` tests in this file that
    don't go through a tool's own error-wrapping, the literal
    `Connection terminated unexpectedly` / `proxy request failed` network
    errors shown above).
  - `tests/tenancy/membership-and-switching.test.ts`: **11/11 pass.**
  - `tests/tenancy/kv-and-resources.test.ts`: **3/3 pass.**
  - Every test file from prompts 2–5 that doesn't touch Neon still passes
    unchanged — no regression anywhere outside the Neon-dependent set.

### External resources still required to close out everything this step's README asks for

None of these were created this session, per this task's own explicit
instruction, and none of this session's work depends on having guessed
what they'll look like — everything above was written to work once they
exist, not worked around:

1. **A real Neon branch's credentials in `step-07-multi-tenancy/.dev.vars`**
   (`MIGRATION_DATABASE_URL`, `DATABASE_URL`) — this alone would turn every
   one of the 13 failures above into a real pass/fail result instead of a
   connection error, with no code change expected to be needed.
2. **A dedicated enterprise Neon project** (not a branch — section 1's
   decision), with its own Hyperdrive binding added to `wrangler.jsonc`
   and `scripts/migrate.ts --targets` run against it — needed to close out
   prompt 4's own still-open item (an end-to-end test against a genuinely
   separate database, not the same-database stand-in this prompt's own
   dedicated-tier test uses) and to give `app.tenants` its first real
   enterprise row.
3. **A real OIDC (or SAML) identity provider**, if a maintainer decides to
   actually build prompt 6 beyond this design record — explicitly not set
   up this session, by this task's own instruction.
4. **Deploying** (prompt 8) — not attempted this session, by this task's
   own instruction; everything above was verified locally and with
   `wrangler deploy --dry-run` only.

## 8. Phase 2: external resources created, and updated test results

A separate, explicitly-authorized task created the external Cloudflare and
Neon resources section 7 had flagged as still needed. **No secret or
connection string is reproduced anywhere in this document or in this
task's report** — every ID below is a resource identifier, not a
credential, and none of them alone grants access to anything.

### Cloudflare resources created

| Resource | Name | ID | Notes |
| --- | --- | --- | --- |
| D1 database | `learn-mcp-step-07-auth` | `5e67e77a-91ef-4bd9-867c-34e30abb0b2c` | Empty — Better Auth's own schema migration has not been applied to it (no production migrations this task). Replaces the previous binding, which pointed at **step-06's own D1 database** (`learn-mcp-step-06-auth`) — a leftover from this folder's initial copy-from-step-06 that had never been fixed. |
| KV namespace | `learn-mcp-step-07-notes` | `41ad9141e8d74fb082045a50c4e50890` | Replaces the previous binding, which pointed at **step-06's own KV namespace** (`learn-mcp-step-06-notes`) — same leftover-copy issue as the D1 database. |
| Hyperdrive config | `learn-mcp-step-07-shared-hyperdrive` | `97037923839346f8bd8fa2c74749e27b` | Binding `HYPERDRIVE`. Origin: step-07's own Neon branch (below), connecting as the branch's existing `learn_mcp_step06_connector` role — retrieved via Neon's own password-reveal API (this project has `store_passwords` enabled), never rotated. Caching disabled. Replaces the previous binding, which pointed at **step-06's own Hyperdrive config** (`learn-mcp-step-06-hyperdrive`, origin on step-06's branch) — same leftover-copy issue again. |
| Hyperdrive config | `learn-mcp-step-07-enterprise-hyperdrive` | `6ae60bb57b1e418aa52cb5b501295b06` | Binding `HYPERDRIVE_ENTERPRISE`. Origin: the new dedicated enterprise Neon project (below), connecting as that project's own `neondb_owner` role **temporarily** — see "Remaining blockers" below. Caching disabled. Brand new; nothing to replace. |
| Rate limit namespace | `MCP_RATE_LIMITER` | `712060` | A config value, not a provisioned resource (Workers Rate Limiting namespaces aren't created ahead of time). Replaces `612060`, which this binding had been **silently sharing with step-06's own identical `612060`** the whole time — a real, previously-undetected bug (two different deployed Workers would have shared one rate-limit counter), not just a naming cleanup. |

Nothing from step-06 remains in any active binding — confirmed by diffing
`wrangler.jsonc`'s binding IDs against `npx wrangler d1 list`, `npx
wrangler kv namespace list` and `npx wrangler hyperdrive list`'s own output
before making any change, not assumed.

### Neon resources created

| Resource | Value |
| --- | --- |
| Enterprise project name | `learn-mcp-step-07-enterprise` |
| Enterprise project ID | `old-waterfall-69292668` |
| Enterprise region | `aws-us-east-2` — the same region as the existing shared step-07 branch (not just "closest available"; identical) |
| Enterprise default branch | `br-wild-smoke-bevwtlgd` (name `main`) |
| Enterprise default database | `neondb`, owner role `neondb_owner` (the only role on this project — see below) |
| Shared step-07 branch (confirmed, not created) | `br-broad-lake-bddps6m8`, project `cold-snow-88059482` — matches exactly what this task asked to confirm |

**A real, separate Neon project, not a branch or alias** — the enterprise
tier's whole reason for existing (section 1's decision record). Confirmed
empty after creation (a read-only `information_schema.tables` query
against it returned zero rows) — no production data was written to it.

**Why the Free plan was safe to use for this:** checked against Neon's own
current plan page before creating anything (not assumed) — the Free plan
allows up to 100 projects per account at no monthly cost, and creating an
additional project within that limit does not require upgrading or incur
any charge. This account had exactly 1 project before this task; it has 2
now, both well under the limit.

### Which database each Hyperdrive binding targets

- `HYPERDRIVE` → the shared step-07 Neon branch (`br-broad-lake-bddps6m8`,
  project `cold-snow-88059482`), via its existing `learn_mcp_step06_connector`
  role. This is what every shared-tier company's `forTenantRouted` call
  reaches (`src/tenant-router.ts`).
- `HYPERDRIVE_ENTERPRISE` → the new, separate enterprise Neon project
  (`old-waterfall-69292668`), via its `neondb_owner` role (temporary — see
  below). Not yet reachable by any real company: no `app.tenants` row
  anywhere names `"HYPERDRIVE_ENTERPRISE"` as a `database_binding`, because
  `app.tenants` itself doesn't exist on the shared branch yet (see "Updated
  test results" below) and no production data was written to either
  database this task.

### Credential handling (no secret ever shown)

- The shared Hyperdrive config's connector-role password was retrieved via
  Neon's `GET /projects/{id}/branches/{id}/roles/{role}/reveal_password`
  API (reachable because this project has `store_passwords` enabled) and
  used exactly as-is — **not rotated**, per this task's explicit
  instruction. Every command that could have printed it redirected output
  straight to a local, scratch-only file first, and every value that
  reached this session's own visible output was checked and found free of
  the secret before being shown.
- The enterprise project's owner-role password was read directly from the
  project-creation API response (which Neon returns exactly once, at
  creation time), with the same redirect-to-file discipline — never
  printed, never logged.
- **Local `.dev.vars` was updated with real, working values** —
  `DATABASE_URL` and `MIGRATION_DATABASE_URL` (the shared branch's
  connector and owner roles), `ENTERPRISE_MIGRATION_DATABASE_URL` (the
  enterprise project's owner role, named `MIGRATION_` because, like the
  shared project's owner role, it's for a future migration run, never for
  the Worker itself), and both
  `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE[_ENTERPRISE]`
  variables Miniflare's local Hyperdrive emulation requires once a second
  Hyperdrive binding exists at all (confirmed live: without these, every
  test file fails immediately with "no local hyperdrive connection
  string," before a single test runs). This was possible, and done,
  because every value involved was *retrieved*, never rotated — doing this
  is exactly what let the blocked tests in section 7 actually run for real
  in section 8 below, not just remain configured-but-unverified.
  `.dev.vars` stays gitignored and was never committed.
- `.dev.vars.example` was updated with the same new variable **names**
  only, placeholder values, matching every other variable already there.

### A real bug found while inspecting, fixed as part of this resource creation

**Step-07's rate limit namespace (`612060`) was identical to step-06's
own**, silently sharing one counter between the two deployed Workers this
whole time — found by directly diffing all four steps' `wrangler.jsonc`
files against each other before touching anything, not assumed. Fixed by
changing it to `712060` (the same leading-digit-equals-step-number pattern
already used elsewhere), checked against step-04's `412060`, step-05's
`512060` and step-06's `612060` to confirm no new collision. This, and the
D1/KV bindings still pointing at step-06's own resources (same section,
above), are both findings from this task's own required "inspect before
creating" step — not something a prior task had already caught.

### Verification

- `tsc` (via `npm run typecheck`, which also reruns `wrangler types` to
  pick up the new `HYPERDRIVE_ENTERPRISE` binding): **exit 0.**
- `wrangler deploy --dry-run`: **bundles cleanly** (4947.55 KiB / gzip
  822.89 KiB). Its own binding table confirms every resource by name and
  ID: `env.NOTES` (`41ad9141e8d74fb082045a50c4e50890`), `env.DB`
  (`learn-mcp-step-07-auth`), `env.HYPERDRIVE`
  (`97037923839346f8bd8fa2c74749e27b`), `env.HYPERDRIVE_ENTERPRISE`
  (`6ae60bb57b1e418aa52cb5b501295b06`), `env.MCP_RATE_LIMITER` (120
  requests/60s) — no step-06 ID anywhere in it.
- **No deploy was run** (`wrangler deploy` without `--dry-run`), no
  migration was run, no secret was set with `wrangler secret put`, and no
  role was created, altered or reset on either Neon project — exactly this
  task's own boundaries.

### Updated test results, now that real credentials exist

`npm test`, same as section 7 but with real `.dev.vars` values instead of
placeholders: **19 of 23 test files pass; 104 of 114 individual tests
pass** — up from section 7's 101/114. Every test that was failing purely
because no real Neon connection existed now passes, including both
previously-reported "0/5" and "0/3" Neon-dependent groups from section 7
(`tests/sales-tools.test.ts`'s `describe_schema` tests;
`tests/tenancy/cross-tenant-data.test.ts`'s schema-introspection-only
paths). **The 10 tests still failing all fail for exactly one reason,
confirmed by direct read-only inspection of the real database, not
guessed:**

- `schema_migrations` on the shared step-07 branch lists exactly
  `0001_flat_sales.sql` through `0006_row_level_security.sql` as applied
  (timestamps `2026-12-02T16:53`–`19:24`) — **`0007_tenants_table.sql` and
  `0008_company_settings.sql` have never been run against it.**
  `information_schema.tables` confirms directly: `app.categories`,
  `app.customers`, `app.order_items`, `app.orders`, `app.products` and
  `staging.flat_sales` all exist; `app.tenants` and `app.company_settings`
  do not.
- Every one of the 10 failures is a tool or test that calls
  `forTenantRouted` (`src/tenant-router.ts`) — which, on **every** call,
  queries `app.tenants` first to decide shared vs. enterprise — or touches
  `app.company_settings` directly. Both fail with Postgres's own "relation
  does not exist" error, surfaced either as the tool's own `isError: true`
  (`tests/sales-tools.test.ts`'s `answer_business_question`/
  `compare_designs`, `tests/company-tools.test.ts`'s settings round trip,
  `tests/tenant-isolation-matrix.test.ts`) or as a raw thrown `pg` error
  for the three tests in `tests/tenancy/cross-tenant-data.test.ts` that
  query `app.tenants`/`app.company_settings` directly. **`describe_schema`
  and anything not routed through `forTenantRouted` passes.**
- This is **not** a resource-creation, credential, or configuration
  problem — every resource above is correctly created and reachable, and
  this is now directly confirmed, not inferred from a generic connection
  error the way section 7 had to. It is a **migrations** problem, and
  running `0007`/`0008` against the shared branch is explicitly the next
  phase's job, not this one's (per this task's own "do not run production
  migrations" boundary).
- `tests/tenancy/membership-and-switching.test.ts` (11/11) and
  `tests/tenancy/kv-and-resources.test.ts` (3/3) — the two no-Neon-needed
  files from section 7 — still pass unchanged, as expected.

### Remaining blockers (precise, not generic)

1. **Run `0007_tenants_table.sql` and `0008_company_settings.sql` against
   the shared step-07 branch** (`MIGRATION_DATABASE_URL`, now a real,
   working connection string in `.dev.vars`) — this alone should turn all
   10 remaining failures into real passes, with no code change expected.
   Explicitly deferred: this task's own scope excludes running production
   migrations.
2. **The enterprise Hyperdrive config connects as `neondb_owner`, not a
   least-privilege connector role** — flagged plainly, not left implied.
   Creating that role needs a migration-shaped action (the same kind
   `0005_connector_role.sql` already is) run against the new enterprise
   project, which is the same deferred-migrations boundary as item 1. Do
   **not** run real traffic through `HYPERDRIVE_ENTERPRISE` before this is
   fixed with `wrangler hyperdrive update --origin-user=... --origin-password=...`
   (never rotating the shared branch's existing roles in the process).
3. **No `app.tenants` row exists anywhere** — not for a shared company, and
   not (yet) naming the new enterprise project. A real enterprise tenant
   needs one row inserted (as the owner role, inside a transaction that
   sets `app.tenant_id` first — `app.tenants`' own `FORCE ROW LEVEL
   SECURITY` requires it even for the owner, a finding section 7 already
   recorded) pointing its `database_binding` column at
   `"HYPERDRIVE_ENTERPRISE"`. Also deferred to the migrations phase.
4. **Deploying** (prompt 8) — still not attempted, still out of this task's
   scope.

## 9. Final completion: migrations, deployment, and live verification

A third, separate, explicitly-authorized task completed everything sections
7–8 had flagged as still needed: real migrations, least-privilege roles on
both databases, deployment, and extensive live verification. Nothing in
this section was guessed — every claim below was checked directly, against
either the real database or the real deployed Worker, in this same session.

### Shared database migrations

`node --env-file=.dev.vars scripts/migrate.ts --targets MIGRATION_DATABASE_URL,ENTERPRISE_MIGRATION_DATABASE_URL`
ran both targets in one pass. On the shared branch (`br-broad-lake-bddps6m8`):
`0001`–`0006` were already applied (from earlier session work); **`0007_tenants_table.sql`
and `0008_company_settings.sql` applied cleanly, for the first time, with
zero existing data touched** (no `DROP`/`TRUNCATE`/`DELETE` anywhere in
either file — confirmed by reading them before running anything). `schema_migrations`
now lists all 8 files for this branch.

### Enterprise database migrations and least-privilege role

The same command applied **all 8** migrations fresh to the new, previously
empty enterprise project (`old-waterfall-69292668`) — the identical files
the shared tier uses, per this step's own "same numbered migrations applied
to both" design (section 1). This necessarily also creates `staging.flat_sales`
and its 1NF/2NF teaching progression (`0001`–`0003`) there: these are fixed,
non-tenant-specific rows baked into the migration files themselves (no
`org_id`, no RLS, identical on every environment that has ever run these
migrations), never data read from or copied out of the live shared
database — not what "never copy shared customer/business data into the
enterprise project" is about. **No `scripts/seed-demo-data.ts` run, and no
real business data, was ever copied into the enterprise project.**

- **`0005_connector_role.sql` creates the connector role with NO password**
  (its own comment explains why: a password in a committed file is a leaked
  secret the moment it's pushed) — a genuine, expected follow-up step, not
  an oversight. A fresh, random 24-byte password was generated
  (`crypto.randomBytes`) and set with `ALTER ROLE ... WITH PASSWORD`,
  built into the SQL via `client.escapeLiteral` (not string interpolation),
  value never printed or logged. This is a **new** credential for a
  previously password-less role — not a rotation of anything existing, so
  it doesn't conflict with "never rotate existing credentials."
- Verified directly against the enterprise database (read-only queries, not
  assumed): `pg_roles` shows the connector role has
  `rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false`
  — none of `neondb_owner`'s power (which does have `rolbypassrls: true`,
  exactly matching the shared branch's own documented reasoning in
  `0006_row_level_security.sql` for why `FORCE ROW LEVEL SECURITY` matters).
  `has_schema_privilege(..., 'CREATE')` is `false` for both `app` and
  `staging`. All 7 `app.*` tables (`categories`, `customers`, `order_items`,
  `orders`, `products`, `company_settings`, `tenants`) have
  `relrowsecurity: true, relforcerowsecurity: true` and a `tenant_isolation`
  policy each. Grants match the shared branch's own pattern exactly
  (SELECT/INSERT/UPDATE/DELETE on business tables, SELECT-only on
  `tenants`, SELECT/INSERT/UPDATE on `company_settings`, SELECT on
  `staging.flat_sales`, nothing else).
- The enterprise `HYPERDRIVE_ENTERPRISE` Hyperdrive config, which had been
  pointed at `neondb_owner` temporarily (section 8, explicitly flagged as a
  required follow-up), was switched to this new connector role with
  `wrangler hyperdrive update` — confirmed by reading the updated config
  back: `"user": "learn_mcp_step06_connector"`. **The enterprise owner role
  is no longer used for application traffic anywhere.**
- `.dev.vars` updated with the new role's connection string
  (`ENTERPRISE_DATABASE_URL`, and the matching
  `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE` for
  local Miniflare emulation) — retrieved from the `ALTER ROLE` script's own
  in-memory value, never re-displayed. `.dev.vars.example` updated with the
  same variable names, placeholders only. `.dev.vars` confirmed still
  gitignored (`git check-ignore -v`) throughout.

### Tenant provisioning (the operator-action gap, used honestly)

As section 8 already found: **nothing in this project's own code provisions
an `app.tenants` row** — the connector role only has `SELECT` there by
design. Promoting the two live test companies to their tiers (one stays
implicitly "shared" by having no row at all; the enterprise test company
got an explicit `tier='enterprise', database_binding='HYPERDRIVE_ENTERPRISE'`
row) was done exactly as section 7 documented it would have to be: as the
**owner role**, inside a transaction that sets `app.tenant_id` first (even
the owner needs this, because of `FORCE ROW LEVEL SECURITY`). This remains
a manual, operator-only action — **no tool or script in this project
currently does this safely on its own, and none was added, because
building one was not asked for here.** A future `promote_to_enterprise`
admin tool is the natural next step if a maintainer wants this
self-service.

Test identities created for verification, all clearly named, none real:
"Step 07 Live Test Admin" (shared), "Step 07 Enterprise Test Admin"
(promoted to enterprise), "Step 07 Isolation Test Admin" (shared, for the
cross-company check), "Step 07 Member Test User" and "Step 07 Switch
Member Test" (invited into and later removed from the first company). All
use `@example.com` addresses and a shared throwaway password never reused
anywhere else.

### A real bug found and fixed: timezone-dependent date corruption

**`update_company_settings`'s own test (`tests/company-tools.test.ts`)
failed for real against the live database**: `fiscalYearStart` came back
`"2025-12-31"` instead of the `"2026-01-01"` the column actually holds.
Root cause, confirmed directly (not assumed): `pg`'s built-in type parser
for Postgres's `date` type (OID 1082) builds a JS `Date` from the column's
year/month/day in the **local process timezone**, not UTC. This machine's
local timezone is UTC+5 — so midnight Jan 1 in local time becomes
`2025-12-31T19:00:00.000Z` once read as a `Date` and converted back with
`toISOString()`. Since a SQL `date` has no time-of-day component at all,
there is no "correct" `Date` object for it to become in the first place.
**Fixed in `src/db.ts`** with a global `types.setTypeParser(1082, (v) => v)`,
so every `date` column (here: `app.company_settings.fiscal_year_start`,
`app.orders.order_date`) comes back as the exact `'YYYY-MM-DD'` string
Postgres sent, never a `Date` object. `src/company.ts` and `src/orders.ts`
updated to match (their own `toDateString()` helpers, which had each
independently — and wrongly — asserted "pg parses dates as UTC midnight,"
removed entirely as no longer needed). **This bug would have affected any
deployment run in a non-UTC timezone**, not just this one — confirmed live,
re-verified with the fix in place (the same live `get_company_settings`
call now correctly returns `"2026-01-01"` in production).

### Final local test results

`tsc`: exit 0. `wrangler deploy --dry-run`: clean. Full suite
(`npx vitest run`), after the date-parsing fix and with `vitest.config.ts`'s
`testTimeout` raised from 20s to 45s (two tests were observed to time out at
20s against the real, free-tier Neon computes — which scale to zero after 5
minutes idle and can take several seconds to wake up — and passed cleanly
once given more headroom; not a logic bug, confirmed by rerunning them
alone and watching them pass): **all 23 test files pass; all 114 individual
tests pass.** This is a strict improvement over section 8's 19/23 (104/114)
and section 7's 17/20 (101/114) — every remaining gap from those two
sections is now closed.

### Deployment

- `wrangler deploy` → `https://learn-mcp-step-07.faronaz786.workers.dev`,
  Version ID `4212dabe-59fe-4210-ac75-cf52e5a30b2c`.
- `BETTER_AUTH_SECRET` (freshly generated, 32 random bytes, never reused
  from the local `.dev.vars` value) and `BETTER_AUTH_URL` (the real
  deployed URL) set via `wrangler secret put`, piped directly from
  `crypto.randomBytes`/a literal string — never typed or echoed.
  `DATABASE_URL`/`MIGRATION_DATABASE_URL` were **not** set as Worker
  secrets: both Hyperdrive bindings are already configured, so the Worker
  never falls back to them (`src/db.ts`'s `connect()`), exactly as
  `.dev.vars.example`'s own comment already said.
- **A real bug found and fixed before any request could succeed at all:**
  the brand-new `learn-mcp-step-07-auth` D1 database had never had Better
  Auth's schema applied — identical to the exact incident step-06's own
  `NOTES.md` already records for its first deploy. Fixed with
  `wrangler d1 migrations apply learn-mcp-step-07-auth --remote`
  (both `0001_better_auth_schema.sql` and `0002_rate_limit_schema.sql`)
  before setting secrets.

### Live verification against the real deployment

Every item below is a real HTTP request against
`https://learn-mcp-step-07.faronaz786.workers.dev`, not a local test:

- Unauthenticated `POST /mcp` → `401`. `GET /login`/`GET /signup` → `200`.
  OAuth discovery resolves correctly at both
  `/.well-known/oauth-protected-resource` and
  `/api/auth/.well-known/oauth-authorization-server`.
- A complete, real sign-up → sign-in → Dynamic Client Registration → PKCE
  authorize/consent → token exchange → authenticated `tools/call` chain,
  run against the live server for "Step 07 Live Test Admin."
  `describe_schema` (8 tables), `list_my_companies`, `get_company_settings`
  and `list_company_members` all returned correct real results — matching
  what the local test suite predicts, not just "didn't error."
- **Enterprise routing, proven physically, not just functionally**: "Step
  07 Enterprise Test Admin" was promoted to the enterprise tier (above),
  then called `update_company_settings` for real
  (`currency: EUR, salesThreshold: 42`). A direct, read-only query against
  **both** Neon databases immediately afterward found that row **only** in
  the separate enterprise project — zero matching rows in the shared
  database. This is the one proof in this entire step that could not be
  faked by a routing bug that silently fell back to the shared database:
  the row's physical location was checked directly, not inferred from the
  tool call's own success.
- Shared-tier isolation: a third company ("Step 07 Isolation Test Admin")
  confirmed each company's `list_company_members` lists only its own single
  member.
- `invite_member` → `remove_member` round trip, for a disposable invited
  user ("Step 07 Member Test User"): `invite_member` returned a real
  success result (`role: "member"`) and `remove_member` returned a real
  success result afterward, both confirmed via the tools' own
  `structuredContent` — proving the D1 `member` row was genuinely created
  and then genuinely deleted in admin1's company. The removed user's own
  `list_my_companies` afterward correctly shows only their own separate
  personal organization (created automatically at their own sign-up) —
  never the company they were removed from.
- Unauthorized company switching: `POST /switch-company` naming an
  organization the signed-in test user doesn't belong to → `403`.
- **Not fully closed live, by this task's own "don't claim it if it
  didn't happen" rule**: a planned follow-up check — have an invited
  member explicitly switch into the inviting company, reconnect with a
  fresh token, and confirm the admin-only `list_company_members` is denied
  for them specifically *while scoped to that company* — did not complete.
  Two attempts both failed at the sign-up step for the fresh test identity
  this check needed, hitting the same Cloudflare CPU-time limit described
  below, before the actual switch/reconnect/permission-check logic ever
  ran. **This exact scenario is fully covered by the local test suite**
  (`tests/tenancy/membership-and-switching.test.ts`'s "takes effect on the
  very next tool call over the SAME connection" test, part of the 114/114
  passing above), so it is not an unverified code path — only the *live*
  confirmation of it is missing, and this is stated plainly rather than
  implied as done.
- Last-admin protection, confirmed with a direct raw HTTP `tools/call`
  (bypassing the MCP SDK client — see below for why): `remove_member` on
  the sole admin's own account returned `isError: true`,
  `"Cannot remove ... — they are your company's last remaining admin."`
- Settings-update cache invalidation, confirmed by reading the live KV
  namespace directly (`wrangler kv key list`/`get`, not inferred): the
  enterprise company's `org:<id>:settings` key is **absent** after its
  update (cleared, never repopulated because nothing read it again), while
  the shared company's own key is present and matches its current database
  row exactly.

### A real platform limitation found live, documented rather than worked around

Several live-verification calls — new test-user sign-ups, and once a
sign-in — intermittently, then consistently, failed with Cloudflare error
**1102, "Worker exceeded resource limits."** Isolated directly: a raw HTTP
repeat of the *exact same* `remove_member` call that had just failed
through the `@modelcontextprotocol/client` SDK succeeded immediately and
cleanly. **Root cause: this Worker is deployed on Cloudflare's Workers Free
plan, which enforces a strict per-request CPU-time budget, and Better
Auth's password hashing (scrypt) during sign-up/sign-in is deliberately
CPU-intensive for security — close enough to that budget to fail
intermittently, and to fail consistently once hit repeatedly in quick
succession during this verification session.** This is a genuine Cloudflare
platform constraint, not a bug in this step's multi-tenancy code: every
non-password-hashing tool call succeeded without exception, including
direct repeats of calls that had failed moments earlier through a different
code path. **Not fixed here, by design** — the two ways to address it
(upgrading the Workers plan, or tuning Better Auth's password-hashing cost
parameters) both need a maintainer's explicit, separate decision, and this
task was not authorized to make either. Flagged plainly because any real
deployment of this step on a Free Cloudflare account, including a student's
own fork, is likely to hit this same thing.

### Claude and ChatGPT connector verification

- **Claude: attempted, blocked by a tool-level restriction, not by this
  server.** The browser-automation tool available in this session refuses,
  categorically, to interact with claude.ai's own Settings/Connectors/
  Plugins pages — confirmed by the tool's own refusal message, not a site
  error or a login problem. No custom connector could be added, so no OAuth
  flow, no tool call, and no screenshot could be attempted through that
  path. **This is a restriction on the verification tooling available in
  this session, not evidence of any problem with the deployed server** —
  the server's own OAuth/DCR flow was already proven to work end-to-end
  against a real client in the live-verification section above.
- **ChatGPT: not tested.** No ChatGPT account or session was available in
  this environment, and none was created — creating one was outside this
  task's authorization, and the task explicitly says not to fabricate a
  result.
- **Consequence: no genuine `claude.png` or `chatgpt.png` exists.** Neither
  was fabricated. Producing them is a manual step left for the user — see
  the final checklist.

### Exact external resource state after this task

- Cloudflare: `env.NOTES` (`41ad9141e8d74fb082045a50c4e50890`), `env.DB`
  (`learn-mcp-step-07-auth`, Better Auth schema applied), `env.HYPERDRIVE`
  (`97037923839346f8bd8fa2c74749e27b`, shared branch, connector role),
  `env.HYPERDRIVE_ENTERPRISE` (`6ae60bb57b1e418aa52cb5b501295b06`,
  enterprise project, **its own** connector role — no longer the owner
  role), `MCP_RATE_LIMITER` namespace `712060`. Worker
  `learn-mcp-step-07` deployed, two secrets set.
- Neon: shared branch `br-broad-lake-bddps6m8` (project `cold-snow-88059482`)
  — migrations `0001`–`0008` all applied, pre-existing data untouched.
  Enterprise project `learn-mcp-step-07-enterprise`
  (`old-waterfall-69292668`, branch `br-wild-smoke-bevwtlgd`, region
  `aws-us-east-2`) — migrations `0001`–`0008` applied fresh, its own
  connector role created and in exclusive use by `HYPERDRIVE_ENTERPRISE`,
  one real test tenant row provisioned in `app.tenants` on the shared
  branch pointing at it.

### What is still left — a final checklist for a human

This task completed everything inside its own authorization. These remain,
deliberately, for a maintainer:

1. **`claude.png` and `chatgpt.png`** — add the Step 07 connector
   yourself in claude.ai (Settings → Connectors → Add custom connector,
   URL `https://learn-mcp-step-07.faronaz786.workers.dev/mcp`), sign in or
   sign up when redirected, ask it to use a tool from the connector, and
   screenshot the result. Repeat in ChatGPT if your plan supports custom
   MCP connectors. Crop out anything private before saving either file into
   `step-07-multi-tenancy/`.
2. **The disposable test accounts/companies created for live verification**
   ("Step 07 Live Test Admin," "Step 07 Enterprise Test Admin," "Step 07
   Isolation Test Admin," and the invited-then-removed "Step 07 Member Test
   User"/"Step 07 Switch Member Test") are still live in both Neon
   databases and D1. Harmless (clearly fake, `@example.com`, no real data),
   but a maintainer may want to delete them before or after submission.
3. **A real `promote_to_enterprise` admin tool** doesn't exist — promoting
   a company to the enterprise tier is still a manual operator action
   (direct SQL as the owner role). Worth building if self-service
   enterprise onboarding matters.
4. **The Cloudflare Workers Free-plan CPU-limit risk** (above) — decide
   whether to upgrade the plan or leave it as a known, occasional failure
   mode for sign-up/sign-in on this deployment.
5. **Commit, push, tag `step-07-done`, and submit** — all explicitly left to
   you, per every task's own instruction in this step.
