// Step 6: production-shaped data tools over app.orders/order_items — a
// paginated list, a summary tool reusing answer_business_question's own
// queries, and a transactional write. Every one of these runs through
// forTenant() (src/db.ts), so row-level security (0006_row_level_
// security.sql) is the thing actually keeping a caller inside their own
// company's rows, not just the WHERE org_id = $1 this file also writes —
// the same "two independent guards" reasoning the step's own README asks
// for, not redundancy for its own sake.
import { z } from "zod";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { forTenant } from "./db";
import { BUSINESS_QUESTIONS } from "./sales";

type CallerScope = { userId: string; orgId: string; role: string };

// Thrown only for an expected, recoverable validation failure (unknown
// customer/product) inside a create_order transaction — caught once,
// outside forTenant(), and turned into a normal tool error result. Any
// other error thrown inside forTenant() is a real failure and is left to
// propagate, the same as every other tool in this project.
class OrderValidationError extends Error {}

// An opaque cursor: the (order_date, order_id) of the last row on the
// previous page, base64-encoded so a caller never needs to know or rely on
// its shape. Keyset pagination (not OFFSET) because Stockroom staff will
// page through thousands of orders — OFFSET gets slower the deeper a
// caller pages, and can skip or repeat rows if new orders land between
// page requests; a keyset cursor never does either.
// pg parses a `date` column as a JS Date at UTC midnight — slicing the ISO
// string is safe specifically because it's always midnight UTC, never a
// local-timezone-shifted instant.
function toDateString(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function encodeCursor(orderDate: string, orderId: string): string {
  return Buffer.from(JSON.stringify({ d: orderDate, i: orderId })).toString("base64url");
}

function decodeCursor(cursor: string): { d: string; i: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (typeof parsed.d === "string" && typeof parsed.i === "string") return parsed;
  } catch {
    // fall through to the thrown error below
  }
  throw new OrderValidationError("cursor is not a valid page token from a previous list_orders call.");
}

export function registerOrderTools(
  server: McpServer,
  currentEnv: () => Env,
  resolveCallerScope: (ctx: ServerContext) => Promise<CallerScope | null>,
) {
  server.registerTool(
    "list_orders",
    {
      description:
        "List your company's orders, newest first, with filters (date range, customer name, " +
        "product name) and page-by-page pagination. Pass the previous result's nextCursor to " +
        "get the next page; omit it for the first page.",
      inputSchema: {
        fromDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Earliest order date, YYYY-MM-DD."),
        toDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Latest order date, YYYY-MM-DD."),
        customerName: z.string().min(1).optional().describe("Case-insensitive partial match on customer name."),
        productName: z.string().min(1).optional().describe("Case-insensitive partial match on a product in the order."),
        cursor: z.string().optional().describe("Page token from a previous call's nextCursor."),
        limit: z.number().int().min(1).max(100).default(20).describe("Page size, 1-100. Defaults to 20."),
      },
      outputSchema: {
        orders: z.array(
          z.object({
            orderId: z.string(),
            orderDate: z.string(),
            customerName: z.string(),
            total: z.number(),
          }),
        ),
        nextCursor: z.string().nullable(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ fromDate, toDate, customerName, productName, cursor, limit }, ctx) => {
      const scope = await resolveCallerScope(ctx);
      if (!scope) {
        return {
          isError: true,
          content: [{ type: "text", text: "Your account isn't linked to a company yet." }],
        };
      }
      const cursorValue = cursor ? decodeCursor(cursor) : null;

      try {
        const rows = await forTenant(currentEnv(), scope.orgId, async (client) => {
          // pg parses a `date` column into a JS Date (midnight UTC), unlike
          // the HTTP driver step 5 used — toDateString() below converts
          // back to 'YYYY-MM-DD' before this ever reaches the tool's own
          // z.string() output schema or the cursor this function encodes.
          const { rows } = await client.query<{
            order_id: string;
            order_date: Date;
            customer_name: string;
            total: string;
          }>(
            `SELECT o.order_id, o.order_date, c.name AS customer_name,
                    (SELECT SUM(oi.unit_price * oi.quantity) FROM app.order_items oi
                      WHERE oi.org_id = o.org_id AND oi.order_id = o.order_id) AS total
             FROM app.orders o
             JOIN app.customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
             WHERE o.org_id = $1
               AND ($2::date IS NULL OR o.order_date >= $2)
               AND ($3::date IS NULL OR o.order_date <= $3)
               AND ($4::text IS NULL OR c.name ILIKE '%' || $4 || '%')
               AND ($5::text IS NULL OR EXISTS (
                     SELECT 1 FROM app.order_items oi2
                     JOIN app.products p2 ON p2.org_id = oi2.org_id AND p2.product_id = oi2.product_id
                     WHERE oi2.org_id = o.org_id AND oi2.order_id = o.order_id AND p2.name ILIKE '%' || $5 || '%'
                   ))
               AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6, $7))
             ORDER BY o.order_date DESC, o.order_id DESC
             LIMIT $8`,
            [
              scope.orgId,
              fromDate ?? null,
              toDate ?? null,
              customerName ?? null,
              productName ?? null,
              cursorValue?.d ?? null,
              cursorValue?.i ?? null,
              limit,
            ],
          );
          return rows;
        });

        const orders = rows.map((r) => ({
          orderId: r.order_id,
          orderDate: toDateString(r.order_date),
          customerName: r.customer_name,
          total: Number(r.total),
        }));
        const last = rows.at(-1);
        // Only a full page might have more after it — a short page is
        // always the last one, so there's no next cursor to hand back.
        const nextCursor =
          last && rows.length === limit ? encodeCursor(toDateString(last.order_date), last.order_id) : null;

        return {
          content: [
            {
              type: "text",
              text: orders.length
                ? orders.map((o) => `${o.orderId} (${o.orderDate}) — ${o.customerName}: ${o.total.toFixed(2)}`).join("\n")
                : "No orders match these filters.",
            },
          ],
          structuredContent: { orders, nextCursor },
        };
      } catch (error) {
        if (error instanceof OrderValidationError) {
          return { isError: true, content: [{ type: "text", text: error.message }] };
        }
        throw error;
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      description:
        "Totals for your company's sales, grouped by month, product or customer. Reuses the " +
        "same fixed queries as answer_business_question's monthly_revenue/top_products/" +
        "top_customers.",
      inputSchema: {
        groupBy: z.enum(["month", "product", "customer"]).describe("How to group the totals."),
      },
      outputSchema: { groupBy: z.string(), rows: z.array(z.record(z.string(), z.unknown())) },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ groupBy }, ctx) => {
      const scope = await resolveCallerScope(ctx);
      if (!scope) {
        return {
          isError: true,
          content: [{ type: "text", text: "Your account isn't linked to a company yet." }],
        };
      }
      const question = { month: "monthly_revenue", product: "top_products", customer: "top_customers" }[groupBy] as
        | "monthly_revenue"
        | "top_products"
        | "top_customers";
      const rows = await forTenant(currentEnv(), scope.orgId, async (client) => {
        const { rows } = await client.query(BUSINESS_QUESTIONS[question].sql, [scope.orgId]);
        return rows;
      });
      return {
        content: [{ type: "text", text: rows.length ? JSON.stringify(rows, null, 2) : "No sales data yet." }],
        structuredContent: { groupBy, rows },
      };
    },
  );

  server.registerTool(
    "create_order",
    {
      description:
        "Create a new order for one of your company's customers, with one or more line items. " +
        "Copies each product's current price into the order at the moment of creation — later " +
        "catalog price changes never rewrite an existing order's total.",
      inputSchema: {
        customerId: z.number().int().positive().describe("The customer's id, from list_orders or your records."),
        lineItems: z
          .array(
            z.object({
              productId: z.number().int().positive(),
              quantity: z.number().int().positive(),
            }),
          )
          .min(1)
          .describe("One or more products and quantities. At least one item is required."),
        orderDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("YYYY-MM-DD. Defaults to today."),
      },
      outputSchema: {
        orderId: z.string(),
        orderDate: z.string(),
        customerId: z.number(),
        total: z.number(),
        lineItems: z.array(
          z.object({ productId: z.number(), quantity: z.number(), unitPrice: z.number() }),
        ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ customerId, lineItems, orderDate }, ctx) => {
      const scope = await resolveCallerScope(ctx);
      if (!scope) {
        return {
          isError: true,
          content: [{ type: "text", text: "Your account isn't linked to a company yet." }],
        };
      }

      try {
        const order = await forTenant(currentEnv(), scope.orgId, async (client) => {
          // Row-level security already makes "belongs to another company"
          // and "doesn't exist at all" return the identical zero rows here
          // — so this one message is correct, and not misleading, either
          // way (book lesson 19.10's "identical not found" requirement).
          const { rows: customerRows } = await client.query(
            "SELECT 1 FROM app.customers WHERE org_id = $1 AND customer_id = $2",
            [scope.orgId, customerId],
          );
          if (customerRows.length === 0) {
            throw new OrderValidationError(`Customer ${customerId} not found in your company.`);
          }

          const priced: { productId: number; quantity: number; unitPrice: number }[] = [];
          for (const item of lineItems) {
            const { rows: productRows } = await client.query<{ price: string }>(
              "SELECT price FROM app.products WHERE org_id = $1 AND product_id = $2",
              [scope.orgId, item.productId],
            );
            if (productRows.length === 0) {
              throw new OrderValidationError(`Product ${item.productId} not found in your company's catalog.`);
            }
            priced.push({ productId: item.productId, quantity: item.quantity, unitPrice: Number(productRows[0]!.price) });
          }

          const orderId = `ORD-${crypto.randomUUID()}`;
          const effectiveDate = orderDate ?? new Date().toISOString().slice(0, 10);

          await client.query(
            "INSERT INTO app.orders (org_id, order_id, order_date, customer_id) VALUES ($1, $2, $3, $4)",
            [scope.orgId, orderId, effectiveDate, customerId],
          );
          for (const item of priced) {
            await client.query(
              "INSERT INTO app.order_items (org_id, order_id, product_id, unit_price, quantity) VALUES ($1, $2, $3, $4, $5)",
              [scope.orgId, orderId, item.productId, item.unitPrice, item.quantity],
            );
          }

          const total = priced.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
          return { orderId, orderDate: effectiveDate, customerId, total, lineItems: priced };
        });

        return {
          content: [
            {
              type: "text",
              text: `Created order ${order.orderId} for customer ${order.customerId}, total ${order.total.toFixed(2)}.`,
            },
          ],
          structuredContent: order,
        };
      } catch (error) {
        if (error instanceof OrderValidationError) {
          return { isError: true, content: [{ type: "text", text: error.message }] };
        }
        throw error;
      }
    },
  );
}
