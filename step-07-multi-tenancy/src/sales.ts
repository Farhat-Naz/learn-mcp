// Step 5, prompt 6: three read-only tools over the normalized schema. None
// of them ever accepts SQL from the model — every query a caller can run is
// one of a fixed, hand-written set selected by an enum, parameterized only
// by the caller's own org_id (resolveCallerScope, never a tool argument).
// This is the same reasoning the notes tools already follow for scoping,
// applied to a new risk: a tool that let the model supply SQL directly would
// let it read (or, with a careless implementation, write) anything in the
// database, across every tenant, regardless of annotations or descriptions.
import { z } from "zod";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { connect } from "./db";
import { forTenantRouted } from "./tenant-router";
import type { TenantContext } from "./tenant";

// The demo company seeded by `npm run db:seed` (scripts/seed-demo-data.ts).
// compare_designs deliberately reports on this fixed company, not the
// caller's own org: it exists to compare two schema *designs* for the same
// underlying facts (the spreadsheet staging.flat_sales came from), and only
// the demo company is guaranteed to hold the normalized copy of exactly
// those facts. A caller's own org may hold entirely different, unrelated
// sales data, or none yet.
const DEMO_ORG_ID = "org_demo_stockroom";

type ColumnInfo = { name: string; type: string; nullable: boolean };
type ForeignKeyInfo = { column: string; referencesTable: string; referencesColumn: string };
type TableInfo = {
  schema: string;
  table: string;
  columns: ColumnInfo[];
  primaryKey: string[];
  foreignKeys: ForeignKeyInfo[];
};

// Reads Postgres's own catalog (information_schema), not application data —
// safe to run with no org filter, since table/column structure is shared by
// every tenant in this shared-tables model (book lesson 19.1). Limited to
// the app schema plus staging.flat_sales (the one staging table
// compare_designs below actually uses): the staging.*_1nf/_2nf tables are
// intermediate teaching artifacts for NOTES.md, not part of the schema this
// server exposes to a caller.
async function loadSchema(env: Env): Promise<TableInfo[]> {
  // Catalog metadata, not application rows — RLS never applies to
  // information_schema/pg_catalog, so this intentionally does not go
  // through forTenant(): there is no tenant to scope it to.
  const client = await connect(env);
  let columns: { table_schema: string; table_name: string; column_name: string; data_type: string; is_nullable: string }[];
  let primaryKeys: { table_schema: string; table_name: string; column_name: string }[];
  let foreignKeys: { table_schema: string; table_name: string; column_name: string; foreign_table_name: string; foreign_column_name: string }[];
  try {
    ({ rows: columns } = await client.query(
      `SELECT table_schema, table_name, column_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'app' OR (table_schema = 'staging' AND table_name = 'flat_sales')
       ORDER BY table_schema, table_name, ordinal_position`,
    ));

    // pg_constraint, not information_schema.table_constraints: confirmed
    // live that table_constraints' own visibility rule is stricter than
    // plain SELECT privilege (it returned zero rows for staging.flat_sales
    // under the least-privilege connector role, which only ever has SELECT
    // there, while key_column_usage — joined on table_constraints in the
    // version this replaced — showed the row fine on its own). pg_catalog
    // tables carry no such privilege-filtered view, so this reads directly
    // from there, the same choice already made for foreignKeys below.
    ({ rows: primaryKeys } = await client.query(
      `SELECT ns.nspname AS table_schema, cls.relname AS table_name, a.attname AS column_name
       FROM pg_constraint con
       JOIN pg_class cls ON cls.oid = con.conrelid
       JOIN pg_namespace ns ON ns.oid = cls.relnamespace
       JOIN unnest(con.conkey) WITH ORDINALITY AS ord(attnum, pos) ON true
       JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ord.attnum
       WHERE con.contype = 'p'
         AND (ns.nspname = 'app' OR (ns.nspname = 'staging' AND cls.relname = 'flat_sales'))
       ORDER BY ns.nspname, cls.relname, ord.pos`,
    ));

    // Deliberately NOT information_schema.key_column_usage joined to
    // constraint_column_usage by constraint_name alone: for a composite key
    // (every FK here is (org_id, ...) — see 0004_3nf.sql) that join has no
    // way to line up which referencing column matches which referenced
    // column, so it returns every combination — a 2-column FK produces 4
    // rows instead of 2, including wrong pairs like org_id -> order_id.
    // Confirmed this failure live against this exact schema before fixing
    // it. pg_constraint's conkey/confkey are parallel arrays already in the
    // right order; unnest(...) WITH ORDINALITY on both and joining on that
    // shared ordinal position pairs each column with the one actually meant
    // to match it.
    ({ rows: foreignKeys } = await client.query(
      `SELECT ns.nspname AS table_schema, cls.relname AS table_name,
              a.attname AS column_name,
              fcls.relname AS foreign_table_name, af.attname AS foreign_column_name
       FROM pg_constraint con
       JOIN pg_class cls ON cls.oid = con.conrelid
       JOIN pg_namespace ns ON ns.oid = cls.relnamespace
       JOIN pg_class fcls ON fcls.oid = con.confrelid
       JOIN unnest(con.conkey) WITH ORDINALITY AS ord(attnum, pos) ON true
       JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ord.attnum
       JOIN unnest(con.confkey) WITH ORDINALITY AS ford(attnum, pos) ON ford.pos = ord.pos
       JOIN pg_attribute af ON af.attrelid = con.confrelid AND af.attnum = ford.attnum
       WHERE con.contype = 'f' AND ns.nspname = 'app'`,
    ));
  } finally {
    await client.end();
  }

  const tables = new Map<string, TableInfo>();
  const keyFor = (schema: string, table: string) => `${schema}.${table}`;

  for (const col of columns) {
    const key = keyFor(col.table_schema, col.table_name);
    if (!tables.has(key)) {
      tables.set(key, {
        schema: col.table_schema,
        table: col.table_name,
        columns: [],
        primaryKey: [],
        foreignKeys: [],
      });
    }
    tables.get(key)!.columns.push({
      name: col.column_name,
      type: col.data_type,
      nullable: col.is_nullable === "YES",
    });
  }
  for (const pk of primaryKeys) {
    tables.get(keyFor(pk.table_schema, pk.table_name))?.primaryKey.push(pk.column_name);
  }
  for (const fk of foreignKeys) {
    tables.get(keyFor(fk.table_schema, fk.table_name))?.foreignKeys.push({
      column: fk.column_name,
      referencesTable: fk.foreign_table_name,
      referencesColumn: fk.foreign_column_name,
    });
  }
  return [...tables.values()];
}

// Each entry is a single, fixed, parameterized query ($1 = org_id, never
// anything from a tool argument) — the only "question" a caller can ask is
// which of these ten names to run, never the SQL itself.
export const BUSINESS_QUESTIONS = {
  total_revenue: {
    description: "Total revenue across all orders.",
    sql: `SELECT SUM(oi.unit_price * oi.quantity) AS total_revenue
          FROM app.order_items oi WHERE oi.org_id = $1`,
  },
  monthly_revenue: {
    description: "Revenue grouped by calendar month.",
    sql: `SELECT date_trunc('month', o.order_date) AS month,
                 SUM(oi.unit_price * oi.quantity) AS revenue
          FROM app.orders o
          JOIN app.order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE o.org_id = $1 GROUP BY 1 ORDER BY 1`,
  },
  top_products: {
    description: "The 10 products with the most revenue.",
    sql: `SELECT p.name, SUM(oi.quantity) AS units_sold,
                 SUM(oi.unit_price * oi.quantity) AS revenue
          FROM app.order_items oi
          JOIN app.products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
          WHERE oi.org_id = $1 GROUP BY p.name ORDER BY revenue DESC LIMIT 10`,
  },
  top_customers: {
    description: "The 10 customers who have spent the most.",
    sql: `SELECT c.name, SUM(oi.unit_price * oi.quantity) AS total_spent
          FROM app.orders o
          JOIN app.order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          JOIN app.customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
          WHERE o.org_id = $1 GROUP BY c.name ORDER BY total_spent DESC LIMIT 10`,
  },
  category_revenue: {
    description: "Revenue grouped by product category.",
    sql: `SELECT cat.name, SUM(oi.unit_price * oi.quantity) AS revenue
          FROM app.order_items oi
          JOIN app.products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
          JOIN app.categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
          WHERE oi.org_id = $1 GROUP BY cat.name ORDER BY revenue DESC`,
  },
  average_order_value: {
    description: "The average total value of an order.",
    sql: `SELECT AVG(order_total) AS average_order_value FROM (
            SELECT o.order_id, SUM(oi.unit_price * oi.quantity) AS order_total
            FROM app.orders o
            JOIN app.order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
            WHERE o.org_id = $1 GROUP BY o.order_id
          ) per_order`,
  },
  revenue_by_city: {
    description: "Revenue grouped by the customer's city.",
    sql: `SELECT c.city, SUM(oi.unit_price * oi.quantity) AS revenue
          FROM app.orders o
          JOIN app.customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
          JOIN app.order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE o.org_id = $1 GROUP BY c.city ORDER BY revenue DESC`,
  },
  repeat_customers: {
    description: "Customers with more than one order, by order count.",
    sql: `SELECT c.name, COUNT(*) AS order_count
          FROM app.orders o
          JOIN app.customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
          WHERE o.org_id = $1 GROUP BY c.name HAVING COUNT(*) > 1 ORDER BY order_count DESC`,
  },
  orders_per_month: {
    description: "The number of orders placed each calendar month.",
    sql: `SELECT date_trunc('month', order_date) AS month, COUNT(*) AS order_count
          FROM app.orders WHERE org_id = $1 GROUP BY 1 ORDER BY 1`,
  },
  largest_order: {
    description: "The single largest order by total value.",
    sql: `SELECT o.order_id, SUM(oi.unit_price * oi.quantity) AS order_total
          FROM app.orders o
          JOIN app.order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE o.org_id = $1 GROUP BY o.order_id ORDER BY order_total DESC LIMIT 1`,
  },
} as const;

type BusinessQuestion = keyof typeof BUSINESS_QUESTIONS;
const BUSINESS_QUESTION_NAMES = Object.keys(BUSINESS_QUESTIONS) as [BusinessQuestion, ...BusinessQuestion[]];

// The subset of questions above that can be asked the same way of the flat,
// denormalized staging.flat_sales table — grouping by a raw text column
// instead of joining a real table. Only comparisons that are meaningful on
// both designs belong here (e.g. "repeat_customers" needs a real orders
// table to count distinct orders per customer, which flat_sales has no
// reliable way to do, so it is deliberately left out).
const COMPARABLE_QUESTIONS = {
  total_revenue: `SELECT SUM(unit_price * quantity) AS total_revenue FROM staging.flat_sales`,
  monthly_revenue: `SELECT date_trunc('month', order_date) AS month,
                            SUM(unit_price * quantity) AS revenue
                     FROM staging.flat_sales GROUP BY 1 ORDER BY 1`,
  // No LIMIT here, unlike BUSINESS_QUESTIONS.top_products: the flat design
  // groups by the raw product_name text, so a crammed row's comma-joined
  // bundle becomes its own one-off group — exactly the anomaly this tool
  // exists to surface, so it must never be the group a LIMIT happens to cut.
  // staging.flat_sales only ever has a handful of distinct product_name
  // values (real products plus the 3 bundles), so leaving this unbounded
  // is safe.
  top_products: `SELECT product_name AS name, SUM(quantity) AS units_sold,
                         SUM(unit_price * quantity) AS revenue
                  FROM staging.flat_sales GROUP BY product_name ORDER BY revenue DESC`,
} as const;
type ComparableQuestion = keyof typeof COMPARABLE_QUESTIONS;
const COMPARABLE_QUESTION_NAMES = Object.keys(COMPARABLE_QUESTIONS) as [ComparableQuestion, ...ComparableQuestion[]];

export function registerSalesTools(
  server: McpServer,
  currentEnv: () => Env,
  resolveCallerScope: (ctx: ServerContext) => Promise<TenantContext | null>,
) {
  server.registerTool(
    "describe_schema",
    {
      description:
        "Describe the sales database's tables, columns, primary keys and foreign keys. " +
        "Use this before answer_business_question or compare_designs if you need to know " +
        "what data is available or how the tables relate.",
      inputSchema: {},
      outputSchema: {
        tables: z.array(
          z.object({
            schema: z.string(),
            table: z.string(),
            columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
            primaryKey: z.array(z.string()),
            foreignKeys: z.array(
              z.object({ column: z.string(), referencesTable: z.string(), referencesColumn: z.string() }),
            ),
          }),
        ),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (_args, ctx) => {
      const scope = await resolveCallerScope(ctx);
      if (!scope) {
        return {
          isError: true,
          content: [{ type: "text", text: "Your account isn't linked to a company yet." }],
        };
      }
      const tables = await loadSchema(currentEnv());
      const text = tables
        .map((t) => {
          const cols = t.columns.map((c) => `${c.name} ${c.type}${c.nullable ? "" : " not null"}`).join(", ");
          const pk = t.primaryKey.length ? ` | primary key (${t.primaryKey.join(", ")})` : "";
          const fks = t.foreignKeys
            .map((fk) => `${fk.column} -> ${fk.referencesTable}.${fk.referencesColumn}`)
            .join(", ");
          return `${t.schema}.${t.table}: ${cols}${pk}${fks ? ` | foreign keys: ${fks}` : ""}`;
        })
        .join("\n");
      return { content: [{ type: "text", text }], structuredContent: { tables } };
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      description:
        "Answer one of ten fixed business questions about your company's own sales data " +
        "(e.g. monthly_revenue, top_products, top_customers). Always scoped to your own " +
        "company — never accepts SQL or any other question.",
      inputSchema: {
        question: z.enum(BUSINESS_QUESTION_NAMES).describe(
          `One of: ${BUSINESS_QUESTION_NAMES.map((n) => `${n} (${BUSINESS_QUESTIONS[n].description})`).join("; ")}`,
        ),
      },
      outputSchema: { question: z.string(), rows: z.array(z.record(z.string(), z.unknown())) },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ question }, ctx) => {
      const scope = await resolveCallerScope(ctx);
      if (!scope) {
        return {
          isError: true,
          content: [{ type: "text", text: "Your account isn't linked to a company yet." }],
        };
      }
      const rows = await forTenantRouted(currentEnv(), scope.orgId, async (client) => {
        const { rows } = await client.query(BUSINESS_QUESTIONS[question].sql, [scope.orgId]);
        return rows;
      });
      return {
        content: [
          { type: "text", text: rows.length ? JSON.stringify(rows, null, 2) : "No matching data yet." },
        ],
        structuredContent: { question, rows },
      };
    },
  );

  server.registerTool(
    "compare_designs",
    {
      description:
        "Run one business question two ways on the same underlying sales data: once against " +
        "the original flat spreadsheet (staging.flat_sales) and once against the normalized " +
        "demo company's tables, and report any difference. Use this to see what normalizing " +
        "the schema actually fixed, not to answer questions about your own company's data " +
        "(use answer_business_question for that).",
      inputSchema: {
        question: z.enum(COMPARABLE_QUESTION_NAMES).describe(
          "One of: total_revenue, monthly_revenue, top_products — asked both ways.",
        ),
      },
      outputSchema: {
        question: z.string(),
        flatRows: z.array(z.record(z.string(), z.unknown())),
        normalizedRows: z.array(z.record(z.string(), z.unknown())),
        note: z.string(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ question }, ctx) => {
      // Still gated on company membership, like every other tool here —
      // but deliberately reports on the fixed demo company's data (see the
      // comment on DEMO_ORG_ID above), not the caller's own org, because
      // this tool compares two *designs* for the same facts, not two
      // companies' data.
      const scope = await resolveCallerScope(ctx);
      if (!scope) {
        return {
          isError: true,
          content: [{ type: "text", text: "Your account isn't linked to a company yet." }],
        };
      }
      const env = currentEnv();
      // staging.flat_sales carries no org_id and has no RLS policy at all —
      // reading it needs no tenant context, so this one connects plainly
      // rather than through forTenant().
      const flatClient = await connect(env);
      let flatRows: Record<string, unknown>[];
      try {
        ({ rows: flatRows } = await flatClient.query(COMPARABLE_QUESTIONS[question]));
      } finally {
        await flatClient.end();
      }
      // The normalized side DOES live in app.* (RLS-protected once
      // 0006_row_level_security.sql is applied), so it must go through
      // forTenant() — scoped to the fixed demo org, not the caller's own,
      // per the DEMO_ORG_ID comment above.
      const normalizedRows = await forTenantRouted(env, DEMO_ORG_ID, async (client) => {
        const { rows } = await client.query(BUSINESS_QUESTIONS[question].sql, [DEMO_ORG_ID]);
        return rows;
      });

      let note: string;
      if (question === "top_products") {
        const crammedGroup = flatRows.find((row) => typeof row.name === "string" && row.name.includes(","));
        note = crammedGroup
          ? `Watch product_name on the flat side: '${crammedGroup.name}' is counted as one ` +
            "single product there, not several — the normalized side counts each product " +
            "separately instead."
          : "No crammed multi-product row showed up as its own group here.";
      } else if (question === "total_revenue") {
        // Quantified, not just a generic "they might differ": a live tester
        // who sees two different totals (e.g. 2720.42 vs 2744.16) needs the
        // exact gap and its cause, not a hint to go re-derive it themselves.
        const flatTotal = Number(flatRows[0]?.total_revenue);
        const normalizedTotal = Number(normalizedRows[0]?.total_revenue);
        const diff = Math.round((normalizedTotal - flatTotal) * 100) / 100;
        note =
          diff === 0
            ? "Both totals match exactly."
            : `Totals differ by ${Math.abs(diff).toFixed(2)} (normalized ${diff > 0 ? "higher" : "lower"}) ` +
              "— entirely explained by the 3 crammed rows (ORD-1050, ORD-1051, ORD-1052; see " +
              "NOTES.md): each packed several products under one ambiguous price, which " +
              `${diff > 0 ? "undercounts" : "overcounts"} their true combined value compared to ` +
              "each product's own correct price.";
      } else {
        note = "If these totals differ, it's because the flat design's crammed rows (see " +
          "NOTES.md) under- or over-count revenue for the products involved.";
      }

      return {
        content: [
          {
            type: "text",
            text:
              `staging.flat_sales:\n${JSON.stringify(flatRows, null, 2)}\n\n` +
              `normalized (demo company):\n${JSON.stringify(normalizedRows, null, 2)}\n\n${note}`,
          },
        ],
        structuredContent: { question, flatRows, normalizedRows, note },
      };
    },
  );
}
