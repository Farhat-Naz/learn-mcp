import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { connectedAuthenticatedClient } from "./helpers/authenticated-mcp-client";

// These three tools (src/sales.ts) are the only ones in this step that talk
// to a real network database (Neon), not a Miniflare-local binding like KV
// or D1 — env.DATABASE_URL here is whatever .dev.vars points at, the same
// "dev" Neon branch db:migrate/db:seed were run against. compare_designs
// always reads the fixed demo company (org_demo_stockroom, seeded by
// `npm run db:seed`), so it returns real data regardless of which org the
// test's own freshly signed-up user ends up with; answer_business_question
// reads that fresh user's own (always brand new, never-seeded) org, so its
// "no data yet" shape is exactly what every test run should see.

type TextBlock = { type: string; text?: string };

function textOf(result: { content: unknown }): string {
  return (result.content as TextBlock[]).map((block) => block.text ?? "").join("");
}

describe("describe_schema", () => {
  it("lists the normalized tables, staging.flat_sales, and their primary keys", async () => {
    const client = await connectedAuthenticatedClient(env, { clientName: "sales-tools-test-client" });

    const result = await client.callTool({ name: "describe_schema", arguments: {} });

    expect(result.isError).toBeFalsy();
    const { tables } = result.structuredContent as {
      tables: { schema: string; table: string; primaryKey: string[] }[];
    };
    const byName = new Map(tables.map((t) => [`${t.schema}.${t.table}`, t]));

    expect(byName.get("app.orders")?.primaryKey).toEqual(["org_id", "order_id"]);
    expect(byName.get("app.order_items")?.primaryKey).toEqual(["org_id", "order_id", "product_id"]);
    expect(byName.get("staging.flat_sales")?.primaryKey).toEqual(["row_id"]);

    await client.close();
  });

  // Regression test: pairing composite foreign-key columns by constraint
  // name alone (joining information_schema.key_column_usage to
  // constraint_column_usage on just the constraint name) returns every
  // combination of the two columns, not the correct one-to-one pairing —
  // confirmed live against this exact schema before the fix (loadSchema in
  // src/sales.ts now joins pg_constraint's conkey/confkey by matching
  // ordinal position instead). Every foreign key in app.* is composite
  // (org_id plus one more column, from 0004_3nf.sql), so a regression here
  // would show up as extra or mismatched rows below, not just a missing
  // feature.
  it("pairs every composite foreign-key column with its correct referenced column, not a cross product", async () => {
    const client = await connectedAuthenticatedClient(env, { clientName: "sales-tools-test-client" });

    const result = await client.callTool({ name: "describe_schema", arguments: {} });

    expect(result.isError).toBeFalsy();
    const { tables } = result.structuredContent as {
      tables: {
        schema: string;
        table: string;
        foreignKeys: { column: string; referencesTable: string; referencesColumn: string }[];
      }[];
    };
    const byName = new Map(tables.map((t) => [`${t.schema}.${t.table}`, t]));

    const orderItemsFks = byName.get("app.order_items")?.foreignKeys ?? [];
    // Exactly 2 rows for order_items -> orders (not 4, the cross-product a
    // name-only join would produce), each column paired with itself.
    expect(
      orderItemsFks.filter((fk) => fk.referencesTable === "orders"),
    ).toEqual([
      { column: "org_id", referencesTable: "orders", referencesColumn: "org_id" },
      { column: "order_id", referencesTable: "orders", referencesColumn: "order_id" },
    ]);
    expect(
      orderItemsFks.filter((fk) => fk.referencesTable === "products"),
    ).toEqual([
      { column: "org_id", referencesTable: "products", referencesColumn: "org_id" },
      { column: "product_id", referencesTable: "products", referencesColumn: "product_id" },
    ]);
    // No cross-pair (e.g. org_id matched to order_id, or product_id to
    // org_id) should exist anywhere in the result.
    for (const fk of orderItemsFks) {
      expect(fk.column).toBe(fk.referencesColumn);
    }

    await client.close();
  });
});

describe("answer_business_question", () => {
  it("returns a single null-total row for total_revenue on a brand new, unseeded org", async () => {
    const client = await connectedAuthenticatedClient(env, { clientName: "sales-tools-test-client" });

    const result = await client.callTool({
      name: "answer_business_question",
      arguments: { question: "total_revenue" },
    });

    expect(result.isError).toBeFalsy();
    const { rows } = result.structuredContent as { rows: { total_revenue: unknown }[] };
    // SQL aggregates without GROUP BY always return exactly one row, even
    // over zero matching rows — the right assertion here is "one row whose
    // total is null," not "zero rows."
    expect(rows).toEqual([{ total_revenue: null }]);
    // "No matching data yet." is only for a true zero-row result (see the
    // monthly_revenue case below) — an aggregate with no GROUP BY always
    // returns exactly one row, even if its value is null.
    expect(textOf(result)).toContain("total_revenue");

    await client.close();
  });

  it("returns zero rows for monthly_revenue (a GROUP BY) on the same unseeded org", async () => {
    const client = await connectedAuthenticatedClient(env, { clientName: "sales-tools-test-client" });

    const result = await client.callTool({
      name: "answer_business_question",
      arguments: { question: "monthly_revenue" },
    });

    expect(result.isError).toBeFalsy();
    const { rows } = result.structuredContent as { rows: unknown[] };
    expect(rows).toEqual([]);

    await client.close();
  });
});

describe("compare_designs", () => {
  it("reports non-empty results from both the flat and normalized demo data for top_products", async () => {
    const client = await connectedAuthenticatedClient(env, { clientName: "sales-tools-test-client" });

    const result = await client.callTool({
      name: "compare_designs",
      arguments: { question: "top_products" },
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      flatRows: { name: string }[];
      normalizedRows: { name: string }[];
      note: string;
    };
    expect(structured.flatRows.length).toBeGreaterThan(0);
    expect(structured.normalizedRows.length).toBeGreaterThan(0);
    // The flat side groups by the raw product_name text, so a crammed row's
    // comma-joined bundle counts as one distinct "product" there — exactly
    // the anomaly this tool exists to surface.
    expect(structured.flatRows.some((r) => r.name.includes(","))).toBe(true);
    expect(structured.normalizedRows.some((r) => r.name.includes(","))).toBe(false);
    expect(structured.note.length).toBeGreaterThan(0);

    await client.close();
  });
});
