// Step 7, prompt 4: the one place that turns a tenant context into the
// right database connection. Tool code calls forTenantRouted() exactly
// like it called forTenant() before this file existed — same signature,
// same (env, orgId, fn) shape — so no tool had to change to gain tier
// routing, and no tool can tell which tier it's talking to from inside fn.
import { Client } from "pg";
import { forTenant, connectUsing, runTenantTransaction } from "./db";

export type TenantRoute = { tier: "shared" } | { tier: "enterprise"; databaseBinding: string };

// Pure and directly unit-testable (tests/tenant-router.test.ts): given a
// raw row from app.tenants (or none, meaning no row exists yet), decides
// the route. No row, or a "shared" row, both mean shared — a company with
// no row at all is the default for every company today, not a gap: every
// row-level-security table from step 6 already scopes correctly for the
// shared tier with nothing further to configure.
export function routeFromTenantRow(
  row: { tier: string; database_binding: string | null } | undefined,
): TenantRoute {
  if (!row || row.tier !== "enterprise") return { tier: "shared" };
  if (!row.database_binding) {
    // A migration-level CHECK constraint (0007_tenants_table.sql) should
    // make this unreachable in practice — checked here anyway, the same
    // "don't trust the invariant blindly" discipline the rest of this
    // project applies to anything that would otherwise be a silent
    // misroute rather than a loud failure.
    throw new Error("Tenant is enterprise-tier with no database_binding recorded.");
  }
  return { tier: "enterprise", databaseBinding: row.database_binding };
}

// Also pure and directly unit-testable: given an already-known route,
// decides which connection string to use — no database I/O here at all.
// Fed a plain object standing in for Env in tests (a "safe local test
// double" per this step's own task, not a mock of pg or a live
// connection).
export function pickConnectionSource(env: Env, route: TenantRoute): { connectionString: string } {
  if (route.tier === "shared") {
    const connectionString = env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL;
    return { connectionString };
  }
  // The binding name comes only from app.tenants (written by migrations/an
  // admin flow, never a tool argument or anything model-controllable), so
  // this dynamic lookup carries no injection risk — but it's still an
  // Env key that doesn't exist in the generated type (every enterprise
  // tenant's binding is created and added to wrangler.jsonc individually,
  // never all at once), hence the narrow, explicit cast instead of
  // `env as any`.
  const binding = (env as unknown as Record<string, { connectionString: string } | undefined>)[
    route.databaseBinding
  ];
  if (!binding || typeof binding.connectionString !== "string") {
    throw new Error(
      `Enterprise tenant database binding "${route.databaseBinding}" is not configured on this Worker.`,
    );
  }
  return { connectionString: binding.connectionString };
}

// The only DB-dependent half: reads one company's own row from
// app.tenants, through the shared database's own forTenant() (RLS already
// means this can only ever see that company's own row, or none).
export async function resolveTenantRoute(env: Env, orgId: string): Promise<TenantRoute> {
  const row = await forTenant(env, orgId, async (client) => {
    const { rows } = await client.query<{ tier: string; database_binding: string | null }>(
      "SELECT tier, database_binding FROM app.tenants WHERE org_id = $1",
      [orgId],
    );
    return rows[0];
  });
  return routeFromTenantRow(row);
}

// The single entry point every business-data tool uses instead of calling
// forTenant() (src/db.ts) directly: resolves the route, connects to
// whichever database it names, and runs `fn` inside the same
// app.tenant_id-scoped transaction forTenant() itself would have used —
// identical behavior for a shared-tier company (this literally calls
// forTenant() for that case), and the same guarantee on a dedicated
// enterprise database, which gets the exact same migrations applied
// (prompt 4's own requirement) and so has the exact same RLS policies to
// scope it.
export async function forTenantRouted<T>(
  env: Env,
  orgId: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const route = await resolveTenantRoute(env, orgId);
  if (route.tier === "shared") {
    return forTenant(env, orgId, fn);
  }
  const { connectionString } = pickConnectionSource(env, route);
  const client = await connectUsing(connectionString);
  return runTenantTransaction(client, orgId, fn);
}
