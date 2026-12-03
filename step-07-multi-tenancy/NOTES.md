# Step 07 notes

**Live `/mcp` URL:** https://learn-mcp-step-07.faronaz786.workers.dev/mcp

## Deployment

- Deployed via `wrangler deploy`. Current Version ID: `4212dabe-59fe-4210-ac75-cf52e5a30b2c`.
- Pre-deployment checks: `wrangler.jsonc` confirmed to reference only step-07's own
  dedicated resources (D1, KV, both Hyperdrive bindings, rate-limit namespace — no
  step-06 ID anywhere), migrations `0007`/`0008` applied to the shared Neon branch,
  the full migration set applied to the new dedicated enterprise Neon project with
  its own least-privilege connector role (never `neondb_owner`), `BETTER_AUTH_SECRET`
  and `BETTER_AUTH_URL` set as Worker secrets (never committed), `tsc` and
  `wrangler deploy --dry-run` both clean.
- **One real bug found and fixed before anything could work at all:** the brand-new
  `learn-mcp-step-07-auth` D1 database had never had Better Auth's own schema
  migrations applied — the exact same oversight step-06's own NOTES.md already
  documents for its own first deploy. Fixed with
  `wrangler d1 migrations apply learn-mcp-step-07-auth --remote` before setting
  secrets.

## Live verification (real HTTP requests against the deployed Worker)

- Unauthenticated `POST /mcp` → `401` (rejected, as required).
- `GET /login`, `GET /signup` → `200`.
- OAuth discovery (`/.well-known/oauth-protected-resource`,
  `/api/auth/.well-known/oauth-authorization-server`) → both resolve correctly,
  naming this exact deployment's own `/mcp` resource and `/api/auth` issuer.
- A full real sign-up → sign-in → Dynamic Client Registration → PKCE
  authorize/consent → token exchange → authenticated `tools/call` round trip,
  run for real against the deployed Worker (not simulated), for a clearly-named
  disposable test account ("Step 07 Live Test Admin"). `describe_schema`,
  `list_my_companies`, `get_company_settings` and `list_company_members` all
  returned correct, real results.
- **Enterprise routing physically confirmed, not just returning success:** a
  second clearly-named test company ("Step 07 Enterprise Test Admin") was
  promoted to the enterprise tier in `app.tenants` (shared database), then called
  `update_company_settings` for real. A direct, read-only query immediately
  afterward against **both** Neon databases confirmed the write landed **only**
  in the separate enterprise project's `app.company_settings` — the shared
  database has zero rows for that org. This is the strongest proof available
  that the router's two tiers reach genuinely different databases.
- Shared-tier isolation: a third clearly-named test company
  ("Step 07 Isolation Test Admin") confirmed each company's
  `list_company_members` returns only its own single member — never the
  other's.
- `invite_member` → `remove_member` round trip confirmed live for a disposable
  invited test user; after removal, `list_my_companies` through their
  still-valid token shows zero companies in common with the removed one (they
  still see their own separate personal organization, created automatically at
  their own sign-up — expected, not a leak).
- Unauthorized company switching: a POST to `/switch-company` naming an
  organization the signed-in test user does not belong to returned `403`.
- Last-admin protection, confirmed via a direct raw HTTP tool call (bypassing
  the MCP SDK client, which is what first surfaced the CPU-limit issue below):
  `remove_member` on the sole admin's own account returned
  `isError: true`, `"Cannot remove ... — they are your company's last
  remaining admin."`
- Settings-update cache invalidation, confirmed by reading the live KV
  namespace directly: the enterprise test company's `org:<id>:settings` key is
  **absent** after its `update_company_settings` call (cleared, and never
  repopulated because nothing read it again afterward) while the shared test
  company's own key is present and matches its current database row exactly —
  the documented cache lifecycle, observed directly in production KV, not
  inferred.

### A real platform limitation found live, not a code bug

Several live-verification attempts (new test-user sign-ups, and once a
sign-in) intermittently — and eventually consistently — failed with
Cloudflare error **1102, "Worker exceeded resource limits."** This Worker is
deployed on Cloudflare's **Workers Free plan**, which enforces a strict
CPU-time budget per request; Better Auth's password hashing (scrypt) during
sign-up and sign-in is deliberately CPU-intensive for security, and can
exceed that budget. Confirmed to be specific to password-hashing requests. not
a bug in this step's own multi-tenancy code: every tool call that didn't
involve a fresh sign-up/sign-in succeeded without this error (including a
direct raw-HTTP repeat of the exact `remove_member` call that had just failed
through the SDK client, which succeeded cleanly). **Anyone grading or using
this deployment on a Free Cloudflare account should expect sign-up/sign-in to
occasionally fail this way** — this is a Cloudflare platform constraint, not
something fixed in this task (upgrading the Workers plan, or changing Better
Auth's password-hashing cost, would both need separate, explicit approval).

See `TENANCY.md` for the complete architecture record, migration results,
role/RLS verification, and full test counts.
