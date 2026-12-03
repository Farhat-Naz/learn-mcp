import { describe, expect, it, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { resolveTenantContext } from "../src/tenant";
import { forTenant } from "../src/db";
import {
  applyAuthSchema,
  getAuthenticatedSession,
  connectClientForSession,
} from "./helpers/authenticated-mcp-client";

// The data matrix book lesson 19.12 asks for: acts as one real company
// against every new table and tool this step adds, and must find nothing
// of another company's. Two independent real sign-ups (same pattern as
// tests/notes-tenant-isolation.test.ts), each seeded with its own minimal,
// legitimate order via a direct forTenant() call — not the create_order
// tool itself, since asserting create_order's own behavior is part of what
// this test checks, and a test fixture should not depend on the thing it's
// testing.
beforeAll(async () => {
  await applyAuthSchema(env);
});

async function seedOneOrder(orgId: string, nameSuffix: string) {
  return await forTenant(env, orgId, async (client) => {
    const { rows: cat } = await client.query(
      "INSERT INTO app.categories (org_id, name) VALUES ($1, $2) RETURNING category_id",
      [orgId, `Category ${nameSuffix}`],
    );
    const { rows: prod } = await client.query(
      "INSERT INTO app.products (org_id, category_id, name, price) VALUES ($1, $2, $3, 9.99) RETURNING product_id",
      [orgId, cat[0].category_id, `Product ${nameSuffix}`],
    );
    const { rows: cust } = await client.query(
      "INSERT INTO app.customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Lahore') RETURNING customer_id",
      [orgId, `Customer ${nameSuffix}`, `customer-${nameSuffix}@example.com`],
    );
    const orderId = `ORD-MATRIX-${nameSuffix}`;
    await client.query(
      "INSERT INTO app.orders (org_id, order_id, order_date, customer_id) VALUES ($1, $2, CURRENT_DATE, $3)",
      [orgId, orderId, cust[0].customer_id],
    );
    await client.query(
      "INSERT INTO app.order_items (org_id, order_id, product_id, unit_price, quantity) VALUES ($1, $2, $3, 9.99, 1)",
      [orgId, orderId, prod[0].product_id],
    );
    return { productId: prod[0].product_id as number, customerId: cust[0].customer_id as number, orderId };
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

describe("tenant isolation data matrix: list_orders, get_sales_summary, create_order, answer_business_question", () => {
  it("never lets company A see, summarize, or write against company B's rows", async () => {
    const sessionA = await getAuthenticatedSession(env);
    const sessionB = await getAuthenticatedSession(env);
    const orgA = (await resolveTenantContext(env, sessionA.userId))!.orgId;
    const orgB = (await resolveTenantContext(env, sessionB.userId))!.orgId;
    expect(orgA).not.toBe(orgB);

    const fixtureA = await seedOneOrder(orgA, "A");
    const fixtureB = await seedOneOrder(orgB, "B");

    const clientA = await connectClientForSession(env, sessionA, { clientName: "matrix-a" });
    try {
      // list_orders: sees its own order, never B's.
      const listed = await clientA.callTool({ name: "list_orders", arguments: {} });
      const orderIds = (listed.structuredContent as { orders: { orderId: string }[] }).orders.map((o) => o.orderId);
      expect(orderIds).toContain(fixtureA.orderId);
      expect(orderIds).not.toContain(fixtureB.orderId);

      // get_sales_summary(customer): sees its own customer, never B's.
      const summary = await clientA.callTool({
        name: "get_sales_summary",
        arguments: { groupBy: "customer" },
      });
      const summaryText = JSON.stringify(summary.structuredContent);
      expect(summaryText).toContain("Customer A");
      expect(summaryText).not.toContain("Customer B");

      // answer_business_question(top_customers): same guarantee, different tool.
      const question = await clientA.callTool({
        name: "answer_business_question",
        arguments: { question: "top_customers" },
      });
      const questionText = JSON.stringify(question.structuredContent);
      expect(questionText).toContain("Customer A");
      expect(questionText).not.toContain("Customer B");

      // create_order against B's own customer/product id: must fail exactly
      // like an unknown id would, not succeed and not leak which part of
      // the lookup failed (book lesson 19.10's "identical not found").
      const crossTenantWrite = await clientA.callTool({
        name: "create_order",
        arguments: { customerId: fixtureB.customerId, lineItems: [{ productId: fixtureB.productId, quantity: 1 }] },
      });
      expect(crossTenantWrite.isError).toBe(true);
      expect((crossTenantWrite.content as { text: string }[])[0]?.text).toContain("not found in your company");
    } finally {
      await clientA.close();
      await cleanupOrg(orgA);
      await cleanupOrg(orgB);
    }
  }, 60000); // many sequential real Postgres round trips: 2 sign-ups, 2 multi-insert fixture transactions, 4 tool calls

  // Direct, DB-level check for the one gap the tool layer above can't
  // exercise: a cross-tenant WRITE that an application bug lets through to
  // the database. This is specifically what WITH CHECK (0006_row_level_
  // security.sql) exists to stop, independent of any application code —
  // confirmed by connecting as the actual connector role (not the owner,
  // which bypasses RLS entirely — see that migration's comment) and
  // attempting to insert a row for one org while app.tenant_id names a
  // different one.
  it("rejects a direct insert whose org_id doesn't match the connection's own tenant setting", async () => {
    const sessionA = await getAuthenticatedSession(env);
    const orgA = (await resolveTenantContext(env, sessionA.userId))!.orgId;
    const fixtureA = await seedOneOrder(orgA, "WITHCHECK");

    try {
      await expect(
        forTenant(env, orgA, async (client) => {
          // Tenant is set to orgA, but this INSERT names a different,
          // made-up org — WITH CHECK must reject it regardless of what
          // application code intended.
          await client.query(
            "INSERT INTO app.orders (org_id, order_id, order_date, customer_id) VALUES ($1, 'ORD-SHOULD-FAIL', CURRENT_DATE, $2)",
            ["org_someone_elses_company", fixtureA.customerId],
          );
        }),
      ).rejects.toThrow();
    } finally {
      await cleanupOrg(orgA);
    }
  });
});
