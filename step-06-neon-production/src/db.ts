import { Client } from "pg";

// Cloudflare's own Hyperdrive+Neon guide (developers.cloudflare.com/hyperdrive/
// examples/connect-to-postgres/postgres-database-providers/neon/) uses pg's
// Client, not @neondatabase/serverless: Hyperdrive pools real TCP connections
// at the edge, and the Worker just opens one pg Client per request against
// Hyperdrive's local connectionString — Hyperdrive returns the underlying
// connection to its own pool when that Client ends, so "a new Client per
// request" is the documented pattern, not a connection leak.
//
// Locally (`wrangler dev`), env.HYPERDRIVE isn't configured unless a real
// Hyperdrive resource has been created and bound, so this falls back to
// env.DATABASE_URL — the same local-branch connection string step 5 already
// used, now read by pg directly instead of the HTTP driver.
//
// Called fresh per request/transaction, never cached at module level — same
// reasoning as every other per-request env read in this project (see
// envStorage in src/index.ts): Cloudflare may run many copies of this
// Worker, each needing its own connection.
export async function connect(env: Env): Promise<Client> {
  const connectionString = env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL;
  const client = new Client({ connectionString });
  await client.connect();
  return client;
}

// Opens one connection, runs set_config('app.tenant_id', orgId, true) and
// `fn` inside a single transaction, then commits — or rolls back and
// rethrows if `fn` throws. This is the forTenant() helper book lessons 19.8
// and 19.9 describe: the company is set as a *transaction-local* setting
// (the `true` third argument to set_config, equivalent to SET LOCAL), so it
// can never outlive this one transaction and leak into whatever the next
// request does with a pooled connection.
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
