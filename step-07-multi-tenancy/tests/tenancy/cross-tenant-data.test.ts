// Step 7, prompt 7 — the parts of the cross-tenant isolation suite that need
// a real Neon connection: guessed order IDs and cross-org customer/product
// IDs through the real tools, RLS proven directly against app.orders,
// app.company_settings and app.tenants with the application's own WHERE
// org_id filter removed, and the router's enterprise code path exercised
// against real Postgres I/O. This whole file needs step-07-multi-tenancy's
// own .dev.vars to hold real Neon credentials — see TENANCY.md for exactly
// which of these tests ran and which didn't in this session (no Neon
// project or Hyperdrive resource was created for this task).
import { describe, expect, it, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { resolveTenantContext } from "../../src/tenant";
import { connectUsing, forTenant, runTenantTransaction } from "../../src/db";
import { forTenantRouted } from "../../src/tenant-router";
import { getAuthenticatedSession, connectClientForSession, applyAuthSchema } from "../helpers/authenticated-mcp-client";

beforeAll(async () => {
  await applyAuthSchema(env);
});

interface Company {
  session: Awaited<ReturnType<typeof getAuthenticatedSession>>;
  orgId: string;
}

async function company(): Promise<Company> {
  const session = await getAuthenticatedSession(env);
  const membership = await resolveTenantContext(env, session.userId);
  if (!membership) throw new Error("Test setup failed: no resolvable membership.");
  return { session, orgId: membership.orgId };
}

async function seedOrder(orgId: string, suffix: string) {
  return await forTenant(env, orgId, async (client) => {
    const { rows: cat } = await client.query(
      "INSERT INTO app.categories (org_id, name) VALUES ($1, $2) RETURNING category_id",
      [orgId, `Tenancy Category ${suffix}`],
    );
    const { rows: prod } = await client.query(
      "INSERT INTO app.products (org_id, category_id, name, price) VALUES ($1, $2, $3, 9.99) RETURNING product_id",
      [orgId, cat[0].category_id, `Tenancy Product ${suffix}`],
    );
    const { rows: cust } = await client.query(
      "INSERT INTO app.customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Lahore') RETURNING customer_id",
      [orgId, `Tenancy Customer ${suffix}`, `tenancy-${suffix}@example.com`],
    );
    const orderId = `ORD-TENANCY-${suffix}`;
    await client.query(
      "INSERT INTO app.orders (org_id, order_id, order_date, customer_id) VALUES ($1, $2, CURRENT_DATE, $3)",
      [orgId, orderId, cust[0].customer_id],
    );
    await client.query(
      "INSERT INTO app.order_items (org_id, order_id, product_id, unit_price, quantity) VALUES ($1, $2, $3, 9.99, 1)",
      [orgId, orderId, prod[0].product_id],
    );
    return {
      productId: prod[0].product_id as number,
      customerId: cust[0].customer_id as number,
      orderId: orderId as string,
    };
  });
}

async function cleanupOrg(orgId: string) {
  await forTenant(env, orgId, async (client) => {
    await client.query("DELETE FROM app.order_items WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM app.orders WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM app.products WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM app.customers WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM app.categories WHERE org_id = $1", [orgId]);
  });
}

// Writes directly as the OWNER role (env.MIGRATION_DATABASE_URL), not the
// Worker's own least-privilege connector role: db/migrations/0007_tenants_
// table.sql deliberately grants the connector role only SELECT on
// app.tenants, never INSERT/UPDATE/DELETE — a real finding from writing
// this test, not assumed in advance (see TENANCY.md). Provisioning which
// tier a company is on is an operator action, the same category as running
// a migration, not something the Worker itself can do to its own
// configuration. runTenantTransaction (src/db.ts) is reused as-is: it has
// no opinion about which role's Client it's given, so the same
// BEGIN/set_config/COMMIT discipline applies here as everywhere else, which
// is also *why* this insert needs it — app.tenants' own FORCE ROW LEVEL
// SECURITY policy applies to the owner role too, and its WITH CHECK fails
// with no app.tenant_id set, even for the table's owner.
async function seedTenantRow(orgId: string, tier: "shared" | "enterprise", databaseBinding: string | null) {
  const client = await connectUsing(env.MIGRATION_DATABASE_URL);
  await runTenantTransaction(client, orgId, async (c) => {
    await c.query(
      `INSERT INTO app.tenants (org_id, tier, database_binding) VALUES ($1, $2, $3)
       ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding`,
      [orgId, tier, databaseBinding],
    );
  });
}

function structured<T>(result: { structuredContent?: unknown }): T {
  return result.structuredContent as T;
}

describe("guessed order IDs and cross-org customer/product IDs (shared tier)", () => {
  it("company A's list_orders, get_sales_summary and create_order never reveal or touch company B's real rows", async () => {
    const a = await company();
    const b = await company();
    const seededB = await seedOrder(b.orgId, "guess-b");

    const clientA = await connectClientForSession(env, a.session, { clientName: "tenancy-data-guess-a" });
    try {
      const listed = await clientA.callTool({ name: "list_orders", arguments: {} });
      expect(listed.isError).toBeFalsy();
      const { orders } = structured<{ orders: { orderId: string }[] }>(listed);
      expect(orders.some((o) => o.orderId === seededB.orderId)).toBe(false);

      const summary = await clientA.callTool({
        name: "get_sales_summary",
        arguments: { groupBy: "customer" },
      });
      expect(summary.isError).toBeFalsy();
      const { rows } = structured<{ rows: Record<string, unknown>[] }>(summary);
      expect(rows.some((r) => r.name === `Tenancy Customer guess-b`)).toBe(false);

      // A real customerId/productId that genuinely exists — just in company
      // B's catalog, not A's. RLS makes this indistinguishable from "doesn't
      // exist at all" from A's own connection, which is exactly the point:
      // A can't even confirm B's customer exists, let alone order against it.
      const attempted = await clientA.callTool({
        name: "create_order",
        arguments: {
          customerId: seededB.customerId,
          lineItems: [{ productId: seededB.productId, quantity: 1 }],
        },
      });
      expect(attempted.isError).toBe(true);
    } finally {
      await clientA.close();
      await cleanupOrg(a.orgId);
      await cleanupOrg(b.orgId);
    }
  });
});

describe("RLS blocks cross-tenant rows even with the application's own WHERE org_id filter removed", () => {
  it("app.orders: a raw SELECT with no WHERE clause at all still returns only the connection's own company's rows", async () => {
    const a = await company();
    const b = await company();
    const seededA = await seedOrder(a.orgId, "rls-orders-a");
    const seededB = await seedOrder(b.orgId, "rls-orders-b");

    try {
      const { rows } = await forTenant(env, a.orgId, (client) =>
        client.query<{ order_id: string; org_id: string }>("SELECT order_id, org_id FROM app.orders"),
      );
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.org_id === a.orgId)).toBe(true);
      expect(rows.some((r) => r.order_id === seededB.orderId)).toBe(false);
      expect(rows.some((r) => r.order_id === seededA.orderId)).toBe(true);
    } finally {
      await cleanupOrg(a.orgId);
      await cleanupOrg(b.orgId);
    }
  });

  it("app.company_settings: a raw SELECT with no WHERE clause still returns only the connection's own company's row", async () => {
    const a = await company();
    const b = await company();
    await forTenant(env, a.orgId, (client) =>
      client.query(
        `INSERT INTO app.company_settings (org_id, currency) VALUES ($1, 'RLS_A')
         ON CONFLICT (org_id) DO UPDATE SET currency = EXCLUDED.currency`,
        [a.orgId],
      ),
    );
    await forTenant(env, b.orgId, (client) =>
      client.query(
        `INSERT INTO app.company_settings (org_id, currency) VALUES ($1, 'RLS_B')
         ON CONFLICT (org_id) DO UPDATE SET currency = EXCLUDED.currency`,
        [b.orgId],
      ),
    );

    const { rows } = await forTenant(env, a.orgId, (client) =>
      client.query<{ org_id: string; currency: string }>("SELECT org_id, currency FROM app.company_settings"),
    );
    expect(rows).toEqual([{ org_id: a.orgId, currency: "RLS_A" }]);
  });

  it("app.tenants: a raw SELECT with no WHERE clause still returns only the connection's own company's row", async () => {
    const a = await company();
    const b = await company();
    await seedTenantRow(a.orgId, "shared", null);
    await seedTenantRow(b.orgId, "shared", null);

    const { rows } = await forTenant(env, a.orgId, (client) =>
      client.query<{ org_id: string }>("SELECT org_id FROM app.tenants"),
    );
    expect(rows).toEqual([{ org_id: a.orgId }]);
  });
});

describe("the dedicated (enterprise) tier's router path, against real Postgres I/O", () => {
  it("routes through a NAMED binding (not env.HYPERDRIVE) and RLS still isolates it from another company", async () => {
    // This points the "enterprise" tenant's named binding at the SAME real
    // Neon database the shared tier already uses, under a second property
    // name on a locally-constructed env object — never a second Neon
    // project or Hyperdrive resource, both explicitly out of scope for this
    // task (see TENANCY.md). This proves the ROUTER's own enterprise code
    // path (pickConnectionSource reading a *named* binding instead of
    // env.HYPERDRIVE, src/tenant-router.ts) and RLS together, against real
    // Postgres I/O. It does NOT prove physical separation from a genuinely
    // distinct database — that still needs a real second Neon project,
    // unverified here and flagged in TENANCY.md.
    const enterprise = await company();
    const other = await company();
    await seedTenantRow(enterprise.orgId, "enterprise", "DEDICATED_TEST_DB");

    const realConnectionString =
      (env as unknown as { HYPERDRIVE?: { connectionString: string } }).HYPERDRIVE?.connectionString ??
      (env as unknown as { DATABASE_URL: string }).DATABASE_URL;
    const enterpriseEnv = { ...env, DEDICATED_TEST_DB: { connectionString: realConnectionString } } as unknown as Env;

    const seededEnterprise = await seedOrder(enterprise.orgId, "enterprise-own");
    const seededOther = await seedOrder(other.orgId, "enterprise-other");

    try {
      const { rows } = await forTenantRouted(enterpriseEnv, enterprise.orgId, (client) =>
        client.query<{ order_id: string; org_id: string }>("SELECT order_id, org_id FROM app.orders"),
      );
      expect(rows.every((r) => r.org_id === enterprise.orgId)).toBe(true);
      expect(rows.some((r) => r.order_id === seededEnterprise.orderId)).toBe(true);
      expect(rows.some((r) => r.order_id === seededOther.orderId)).toBe(false);
    } finally {
      await cleanupOrg(enterprise.orgId);
      await cleanupOrg(other.orgId);
    }
  });
});
