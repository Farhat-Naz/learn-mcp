# Step 05 notes

**Live `/mcp` URL:** not yet deployed. This step has only been built and verified
locally and against a disposable Neon `dev` branch — no deploy has happened yet
(see "What's left" at the bottom).

## The flat spreadsheet and its anomalies

`db/migrations/0001_flat_sales.sql` loads `staging.flat_sales`: one row per order
line, with the customer's and product's details repeated on every row instead of
looked up from their own tables, exactly like the spreadsheet Stockroom's
customer actually exported. Verified live against the `dev` branch:

- **Update anomaly.** Aisha Noor appears in 5 rows (`ORD-1001`, `1012`, `1023`,
  `1034`, `1045`), each independently repeating `aisha.noor@example.com` /
  `Lahore`. Running
  `UPDATE staging.flat_sales SET customer_email = 'aisha.noor@newmail.com' WHERE order_id = 'ORD-1045'`
  changed only that one row — the other 4 still showed the old email. Same
  person, two different emails in the same table, because nothing marks any one
  row as "the" record of who Aisha is. (Reverted after confirming it.)
- **Insertion anomaly.** There is no products table — a product's facts exist
  only as a side effect of an order line. `SELECT COUNT(*) FROM staging.flat_sales WHERE product_name ILIKE '%Standing Desk%'`
  returns `0`: there is no way to record that Stockroom's customer wants to add
  a "Standing Desk Converter" to the catalog before anyone has actually bought
  one, short of inventing a fake order.
- **Deletion anomaly.** Hira Shah has exactly one row (`ORD-1049`). Inside a
  transaction, `DELETE FROM staging.flat_sales WHERE order_id = 'ORD-1049'`
  followed by `SELECT COUNT(*) ... WHERE customer_name = 'Hira Shah'` returned
  `0` — deleting her only order erased every fact the table ever held about her
  as a customer, not just the order. (Rolled back, not actually deleted.)

## Normalizing, one form at a time

| Form | Rule | What broke it | Migration |
| --- | --- | --- | --- |
| 1NF | Every column holds one atomic value | 3 rows packed several products into `product_name`/`product_category` (e.g. `'Notebook, Stapler, Whiteboard Marker'`) with one ambiguous `unit_price` | `0002_1nf.sql` → `staging.flat_sales_1nf` |
| 2NF | Every non-key column depends on the *whole* key, not part of it | With key `(order_id, product_name)`, `customer_name`/`email`/`city` depend only on `order_id` — a partial dependency | `0003_2nf.sql` → `staging.orders_2nf` + `staging.order_items_2nf` |
| 3NF | No non-key column depends on another non-key column | `customer_email`/`city` depend on `customer_name`; `product_category`/price depend on `product_name` — transitive dependencies | `0004_3nf.sql` → `app.categories`, `app.products`, `app.customers`, `app.orders`, `app.order_items` |

Verified row counts at each stage against `dev`: 49 untouched + 8 split rows =
`57` in `flat_sales_1nf`; `52` distinct orders and `57` order_items in the 2NF
tables; `4` categories, `12` products, `12` customers, `52` orders, `57`
order_items in the final `app.*` tables after `npm run db:seed`.

**Fixing 1NF needed outside knowledge the table didn't have.** Splitting
`'Notebook, Stapler, Whiteboard Marker'` into three atomic rows is easy — but
the original single `unit_price` (3.50) can't correctly belong to all three.
The real per-product prices came from cross-referencing the *other* 49 rows in
the same sheet (a Notebook is always 3.50 elsewhere), not from anything
recoverable out of the crammed row itself. A 1NF violation can hide a real data
loss that normalizing afterward can only patch with outside knowledge, not fix
for free.

**The copy kept on purpose.** `app.order_items.unit_price` duplicates
`app.products.price` at the moment of sale — that looks like exactly the kind
of redundancy normalization is supposed to remove. It's kept anyway: a
product's catalog price changes over time, but an old order's own total must
keep reflecting what the customer actually paid *then*. If `order_items` only
ever looked up today's `products.price`, raising a product's price would
silently rewrite the total of every past order that ever included it.
Normalization removes *redundant* copies (facts a join can always recover
exactly); this copy records a historical fact a join could never recover,
so it stays.

## Tenancy

Every `app.*` table carries `org_id` in its primary key and in every foreign
key (e.g. `app.orders`'s primary key is `(org_id, order_id)`, matching book
lesson 19.7), so one company's rows can never collide with, or be joined into,
another's. The `staging.*` tables carry no `org_id` at all — they represent the
original, pre-migration spreadsheet, which never belonged to any tenant.

`npm run db:seed` loads the walkthrough data into a fixed demo company
(`org_demo_stockroom`) and, given `--org <your-org-id>`, copies the same data
into a second, real company — insert-only, so it never touches that company's
own data.

## Entity-relationship diagram

```mermaid
erDiagram
    CATEGORIES ||--o{ PRODUCTS : "categorizes"
    CUSTOMERS ||--o{ ORDERS : "places"
    ORDERS ||--o{ ORDER_ITEMS : "contains"
    PRODUCTS ||--o{ ORDER_ITEMS : "sold as"

    CATEGORIES {
        text org_id PK
        int category_id PK
        text name
    }
    PRODUCTS {
        text org_id PK
        int product_id PK
        int category_id FK
        text name
        numeric price "catalog price"
    }
    CUSTOMERS {
        text org_id PK
        int customer_id PK
        text name
        text email
        text city
    }
    ORDERS {
        text org_id PK
        text order_id PK
        date order_date
        int customer_id FK
    }
    ORDER_ITEMS {
        text org_id PK
        text order_id PK
        int product_id PK
        numeric unit_price "copy on purpose: price at time of sale"
        int quantity
    }
```

## Running this locally

```bash
npm run db:migrate          # applies db/migrations/*.sql in order
npm run db:seed             # loads the demo company, optionally --org <id>
```

Both read `DATABASE_URL` from `.dev.vars`. While this step is still being
built, that points at the `dev` Neon branch (safe to experiment on); the
`step-05` branch itself has not had any of these migrations applied yet.

## What's left

- Apply these same migrations to the `step-05` branch itself (not just `dev`)
  — needs sign-off, since that's the branch step 6 builds on.
- Set the production `DATABASE_URL` secret for the real deploy and run
  `wrangler deploy`.
- Test in claude.ai/Claude Desktop and ChatGPT, and add `claude.png` /
  `chatgpt.png` screenshots per the submission checklist.
