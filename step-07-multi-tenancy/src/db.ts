import { Client, types } from "pg";

// Postgres sends a `date` value as plain "YYYY-MM-DD" text (Postgres's own
// default ISO datestyle), with no time-of-day component at all — but pg's
// own default parser for that type (OID 1082) builds a JS `Date` from those
// components in the LOCAL process timezone, not UTC. On any machine whose
// local timezone isn't UTC, that silently shifts the calendar date by one
// day the moment that Date is later read back with `toISOString()` (which
// is always UTC) — confirmed live while building this step, not assumed:
// `app.company_settings.fiscal_year_start`'s own `'2026-01-01'` default
// round-tripped to "2025-12-31" on this exact project's test runner
// (UTC+5). Since a `date` value has no time component to represent in the
// first place, there is no "correct" Date object for it to become — this
// keeps it as the exact string Postgres already sent instead. Registered
// once, globally on the `pg` module (not per-Client — `setTypeParser` has
// no per-connection equivalent), so every date column this project reads
// (src/orders.ts, src/company.ts) is affected the same way.
types.setTypeParser(1082, (value) => value);

// Cloudflare's own Hyperdrive+Neon guide (developers.cloudflare.com/hyperdrive/
// examples/connect-to-postgres/postgres-database-providers/neon/) uses pg's
// Client, not @neondatabase/serverless: Hyperdrive pools real TCP connections
// at the edge, and the Worker just opens one pg Client per request against
// Hyperdrive's local connectionString — Hyperdrive returns the underlying
// connection to its own pool when that Client ends, so "a new Client per
// request" is the documented pattern, not a connection leak.
//
// Called fresh per request/transaction, never cached at module level — same
// reasoning as every other per-request env read in this project (see
// envStorage in src/index.ts): Cloudflare may run many copies of this
// Worker, each needing its own connection.
export async function connectUsing(connectionString: string): Promise<Client> {
  const client = new Client({ connectionString });
  await client.connect();
  return client;
}

// Locally (`wrangler dev`), env.HYPERDRIVE isn't configured unless a real
// Hyperdrive resource has been created and bound, so this falls back to
// env.DATABASE_URL — the shared-tier connection string, read by pg
// directly. Step 7's tenant router (src/tenant-router.ts) is what reaches
// a *different* (enterprise) binding by name — this function only ever
// speaks for the shared database.
export async function connect(env: Env): Promise<Client> {
  return connectUsing(env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL);
}

// Runs `fn` on an already-connected client inside one transaction that has
// first set app.tenant_id, then commits — or rolls back and rethrows if
// `fn` throws — always ending the connection afterward. The transaction-
// scoping logic forTenant() and the tenant router both need, factored out
// so neither has to duplicate it: forTenant() always connects to the
// shared database first; the router connects to whichever database a
// tenant's tier names, then calls this exact same function.
//
// `set_config('app.tenant_id', orgId, true)` (the `true` = transaction-
// local, equivalent to SET LOCAL — book lessons 19.8/19.9) means the
// company can never outlive this one transaction and leak into whatever
// the next request does with a pooled connection.
export async function runTenantTransaction<T>(
  client: Client,
  orgId: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  try {
    await client.query("BEGIN");
    // Bound parameter, never string-interpolated — orgId always comes from
    // a verified D1 membership row or a fixed internal constant, never a
    // tool argument, but this guards against that ever changing by mistake
    // too.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {
      // The connection may already be unusable if the error above was a
      // connection-level failure, not a query error — a failed ROLLBACK
      // must never hide the original error that caused it.
    });
    throw error;
  } finally {
    await client.end();
  }
}

// Opens a connection to the shared database, runs `fn` inside one
// app.tenant_id-scoped transaction, and ends the connection. This is the
// forTenant() helper book lessons 19.8 and 19.9 describe — now also the
// shared-tier half of the tenant router (src/tenant-router.ts), which this
// function knows nothing about: it only ever speaks for the shared
// database, by design, same as before step 7 added routing at all.
//
// Takes `orgId` directly rather than the raw MCP request context: every
// tool already resolves its caller's own org via resolveCallerScope before
// touching data (the existing pattern in src/index.ts), and passing the
// already-verified id here — never a tool argument — keeps this helper
// simple while still letting one caller (compare_designs, intentionally)
// pass a different, fixed id to read the shared demo company instead of the
// caller's own org. See src/sales.ts for why that one case is safe, not a
// bypass.
export async function forTenant<T>(
  env: Env,
  orgId: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = await connect(env);
  return runTenantTransaction(client, orgId, fn);
}
