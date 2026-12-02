// Loads the normalized walkthrough data (staging.orders_2nf /
// order_items_2nf — the 3NF migration's own source of truth) into the
// real, tenant-scoped app.* tables for a demo company, then optionally
// copies that same data into a second, real company so a signed-in
// account has something to see immediately.
//
// Usage:
//   node --env-file=.dev.vars scripts/seed-demo-data.ts
//   node --env-file=.dev.vars scripts/seed-demo-data.ts --org <your-real-org-id>
//
// The demo company's id is fixed (DEMO_ORG_ID below) so this script is
// idempotent for it: re-running clears and reloads only that company's
// app.* rows. The optional --org copy never deletes anything — it only
// inserts — because that id is a real company that may already have its
// own data.
import { Client } from "@neondatabase/serverless";

const DEMO_ORG_ID = "org_demo_stockroom";

function parseTargetOrg(argv: string[]): string | null {
  const flagIndex = argv.indexOf("--org");
  if (flagIndex === -1) return null;
  const value = argv[flagIndex + 1];
  if (!value || value.startsWith("--")) {
    throw new Error("--org requires a value, e.g. --org org_abc123");
  }
  return value;
}

// Deletes, then reloads, one org's app.* rows from the normalized staging
// tables. Deletion order respects the foreign keys above (children before
// parents); insertion order reverses that (parents before children).
async function seedDemoOrg(client: Client, orgId: string): Promise<void> {
  await client.query("DELETE FROM app.order_items WHERE org_id = $1", [orgId]);
  await client.query("DELETE FROM app.orders WHERE org_id = $1", [orgId]);
  await client.query("DELETE FROM app.products WHERE org_id = $1", [orgId]);
  await client.query("DELETE FROM app.customers WHERE org_id = $1", [orgId]);
  await client.query("DELETE FROM app.categories WHERE org_id = $1", [orgId]);

  await client.query(
    `INSERT INTO app.categories (org_id, name)
     SELECT $1, product_category FROM (
       SELECT DISTINCT product_category FROM staging.order_items_2nf
     ) AS categories`,
    [orgId],
  );

  // One row per distinct product name. The walkthrough's own 1NF fix
  // (0002_1nf.sql) already made unit_price consistent per product name,
  // so DISTINCT ON picks that single, real catalog price safely.
  await client.query(
    `INSERT INTO app.products (org_id, category_id, name, price)
     SELECT $1, c.category_id, p.product_name, p.unit_price
     FROM (
       SELECT DISTINCT ON (product_name) product_name, product_category, unit_price
       FROM staging.order_items_2nf
       ORDER BY product_name
     ) AS p
     JOIN app.categories c ON c.org_id = $1 AND c.name = p.product_category`,
    [orgId],
  );

  await client.query(
    `INSERT INTO app.customers (org_id, name, email, city)
     SELECT DISTINCT $1, customer_name, customer_email, customer_city
     FROM staging.orders_2nf`,
    [orgId],
  );

  await client.query(
    `INSERT INTO app.orders (org_id, order_id, order_date, customer_id)
     SELECT $1, o.order_id, o.order_date, c.customer_id
     FROM staging.orders_2nf o
     JOIN app.customers c ON c.org_id = $1 AND c.email = o.customer_email`,
    [orgId],
  );

  await client.query(
    `INSERT INTO app.order_items (org_id, order_id, product_id, unit_price, quantity)
     SELECT $1, oi.order_id, p.product_id, oi.unit_price, oi.quantity
     FROM staging.order_items_2nf oi
     JOIN app.products p ON p.org_id = $1 AND p.name = oi.product_name`,
    [orgId],
  );
}

// Copies the demo org's rows into a second, real org. Only ever inserts —
// a real company's own data is never touched or cleared by this path.
// Fresh identity ids are assigned by omitting category_id/product_id/
// customer_id from the INSERT and re-joining by name/email within the
// target org, exactly like seedDemoOrg does for the demo org itself.
async function copyOrgData(client: Client, fromOrgId: string, toOrgId: string): Promise<void> {
  await client.query(
    `INSERT INTO app.categories (org_id, name)
     SELECT $2, name FROM app.categories WHERE org_id = $1
     ON CONFLICT (org_id, name) DO NOTHING`,
    [fromOrgId, toOrgId],
  );

  await client.query(
    `INSERT INTO app.products (org_id, category_id, name, price)
     SELECT $2, tc.category_id, sp.name, sp.price
     FROM app.products sp
     JOIN app.categories sc ON sc.org_id = $1 AND sc.category_id = sp.category_id
     JOIN app.categories tc ON tc.org_id = $2 AND tc.name = sc.name
     WHERE sp.org_id = $1
     ON CONFLICT (org_id, name) DO NOTHING`,
    [fromOrgId, toOrgId],
  );

  await client.query(
    `INSERT INTO app.customers (org_id, name, email, city)
     SELECT $2, name, email, city FROM app.customers WHERE org_id = $1
     ON CONFLICT (org_id, email) DO NOTHING`,
    [fromOrgId, toOrgId],
  );

  await client.query(
    `INSERT INTO app.orders (org_id, order_id, order_date, customer_id)
     SELECT $2, so.order_id, so.order_date, tc.customer_id
     FROM app.orders so
     JOIN app.customers sc ON sc.org_id = $1 AND sc.customer_id = so.customer_id
     JOIN app.customers tc ON tc.org_id = $2 AND tc.email = sc.email
     WHERE so.org_id = $1
     ON CONFLICT (org_id, order_id) DO NOTHING`,
    [fromOrgId, toOrgId],
  );

  await client.query(
    `INSERT INTO app.order_items (org_id, order_id, product_id, unit_price, quantity)
     SELECT $2, soi.order_id, tp.product_id, soi.unit_price, soi.quantity
     FROM app.order_items soi
     JOIN app.products sp ON sp.org_id = $1 AND sp.product_id = soi.product_id
     JOIN app.products tp ON tp.org_id = $2 AND tp.name = sp.name
     WHERE soi.org_id = $1
     ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
    [fromOrgId, toOrgId],
  );
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error(
      "DATABASE_URL is not set. Run with `node --env-file=.dev.vars scripts/seed-demo-data.ts`.",
    );
  }
  const targetOrg = parseTargetOrg(process.argv.slice(2));

  const client = new Client(databaseUrl);
  await client.connect();
  try {
    console.log(`Seeding demo company (${DEMO_ORG_ID})...`);
    await seedDemoOrg(client, DEMO_ORG_ID);
    console.log("Demo company seeded.");

    if (targetOrg && targetOrg !== DEMO_ORG_ID) {
      console.log(`Copying demo data into ${targetOrg}...`);
      await copyOrgData(client, DEMO_ORG_ID, targetOrg);
      console.log(`Copied into ${targetOrg}.`);
    }
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
