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
import { Client } from "pg";

const DEMO_ORG_ID = "org_demo_stockroom";

// Step 6 forces row-level security on every app.* table
// (0006_row_level_security.sql). This script happens to still work without
// setting a tenant at all, since Neon's neondb_owner role (what it connects
// as) carries BYPASSRLS — confirmed directly against this branch — which
// skips row security unconditionally, before FORCE is even considered. But
// relying on that would make this script correct only by accident of which
// role happens to run it, so every statement below still runs inside a
// transaction that explicitly sets app.tenant_id first anyway — the same
// discipline forTenant() in src/db.ts applies for the Worker itself, where
// the connecting role (the connector, never the owner) has no such
// exemption to rely on.
async function withTenant<T>(client: Client, orgId: string, fn: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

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
  await withTenant(client, orgId, async () => {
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
  });
}

// Copies the demo org's rows into a second, real org. Only ever inserts —
// a real company's own data is never touched or cleared by this path.
//
// Reads and writes happen in two SEPARATE transactions, each with its own
// single app.tenant_id — not because that's simpler, but because it's the
// only correct way to do this once RLS is forced (0006_row_level_
// security.sql): one transaction can only ever see and write rows for the
// one org its own set_config call named, so a single query can never read
// org A's rows and insert org B's rows in the same statement no matter how
// it's written. Reading fromOrgId's rows under a transaction scoped to
// fromOrgId, then writing them under a separate transaction scoped to
// toOrgId, respects that rather than working around it.
async function copyOrgData(client: Client, fromOrgId: string, toOrgId: string): Promise<void> {
  const { categories, products, customers, orders, orderItems } = await withTenant(
    client,
    fromOrgId,
    async () => {
      const categories = (
        await client.query<{ name: string }>("SELECT name FROM app.categories WHERE org_id = $1", [
          fromOrgId,
        ])
      ).rows;
      const products = (
        await client.query<{ name: string; price: string; category_name: string }>(
          `SELECT p.name, p.price, c.name AS category_name
           FROM app.products p
           JOIN app.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
           WHERE p.org_id = $1`,
          [fromOrgId],
        )
      ).rows;
      const customers = (
        await client.query<{ name: string; email: string; city: string }>(
          "SELECT name, email, city FROM app.customers WHERE org_id = $1",
          [fromOrgId],
        )
      ).rows;
      const orders = (
        await client.query<{ order_id: string; order_date: string; customer_email: string }>(
          `SELECT o.order_id, o.order_date, c.email AS customer_email
           FROM app.orders o
           JOIN app.customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
           WHERE o.org_id = $1`,
          [fromOrgId],
        )
      ).rows;
      const orderItems = (
        await client.query<{
          order_id: string;
          product_name: string;
          unit_price: string;
          quantity: number;
        }>(
          `SELECT oi.order_id, p.name AS product_name, oi.unit_price, oi.quantity
           FROM app.order_items oi
           JOIN app.products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
           WHERE oi.org_id = $1`,
          [fromOrgId],
        )
      ).rows;
      return { categories, products, customers, orders, orderItems };
    },
  );

  await withTenant(client, toOrgId, async () => {
    for (const category of categories) {
      await client.query(
        "INSERT INTO app.categories (org_id, name) VALUES ($1, $2) ON CONFLICT (org_id, name) DO NOTHING",
        [toOrgId, category.name],
      );
    }
    for (const product of products) {
      await client.query(
        `INSERT INTO app.products (org_id, category_id, name, price)
         SELECT $1, category_id, $3, $4 FROM app.categories WHERE org_id = $1 AND name = $2
         ON CONFLICT (org_id, name) DO NOTHING`,
        [toOrgId, product.category_name, product.name, product.price],
      );
    }
    for (const customer of customers) {
      await client.query(
        `INSERT INTO app.customers (org_id, name, email, city) VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, email) DO NOTHING`,
        [toOrgId, customer.name, customer.email, customer.city],
      );
    }
    for (const order of orders) {
      await client.query(
        `INSERT INTO app.orders (org_id, order_id, order_date, customer_id)
         SELECT $1, $2, $3, customer_id FROM app.customers WHERE org_id = $1 AND email = $4
         ON CONFLICT (org_id, order_id) DO NOTHING`,
        [toOrgId, order.order_id, order.order_date, order.customer_email],
      );
    }
    for (const item of orderItems) {
      await client.query(
        `INSERT INTO app.order_items (org_id, order_id, product_id, unit_price, quantity)
         SELECT $1, $2, product_id, $4, $5 FROM app.products WHERE org_id = $1 AND name = $3
         ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
        [toOrgId, item.order_id, item.product_name, item.unit_price, item.quantity],
      );
    }
  });
}

async function main() {
  // Reads staging.order_items_2nf/orders_2nf, which the connector role was
  // never granted SELECT on (0005_connector_role.sql only grants it
  // staging.flat_sales, the one staging table compare_designs needs live)
  // — so, same as scripts/migrate.ts, this needs the owner-role variable.
  const databaseUrl = process.env.MIGRATION_DATABASE_URL;
  if (!databaseUrl) {
    throw new Error(
      "MIGRATION_DATABASE_URL is not set. Run with `node --env-file=.dev.vars scripts/seed-demo-data.ts`.",
    );
  }
  const targetOrg = parseTargetOrg(process.argv.slice(2));

  const client = new Client({ connectionString: databaseUrl });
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
