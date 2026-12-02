-- First Normal Form: every column must hold a single, atomic value — no
-- lists packed into one cell. staging.flat_sales breaks this in exactly
-- the three rows noted in 0001_flat_sales.sql: product_name and
-- product_category each hold a comma-separated list (e.g. 'Notebook,
-- Stapler, Whiteboard Marker'), with one unit_price/quantity pair that
-- cannot actually belong to all of the listed products at once.
--
-- staging.flat_sales itself is left untouched (compare_designs, the tool
-- added in prompt 6, queries it directly to show "before" results next to
-- the normalized tables). This migration creates the "after 1NF" copy:
-- one row per product, every column atomic.
create table staging.flat_sales_1nf (
  row_id integer generated always as identity primary key,
  order_id text not null,
  order_date date not null,
  customer_name text not null,
  customer_email text not null,
  customer_city text not null,
  product_name text not null,
  product_category text not null,
  unit_price numeric(10, 2) not null,
  quantity integer not null
);

-- The 49 single-product rows are already atomic — they move across
-- unchanged.
insert into staging.flat_sales_1nf
  (order_id, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity)
select order_id, order_date, customer_name, customer_email, customer_city,
       product_name, product_category, unit_price, quantity
from staging.flat_sales
where order_id not in ('ORD-1050', 'ORD-1051', 'ORD-1052');

-- The 3 crammed rows are split one row per product. Splitting on its own
-- can't recover each product's real price or how many of it sold — the
-- single unit_price/quantity in the crammed row genuinely cannot tell you
-- that, which is exactly why 1NF matters. The correct per-product prices
-- below come from cross-referencing the same products elsewhere in this
-- sheet (e.g. a Notebook is 3.50 on every other row), not from anything
-- recoverable out of the crammed row itself — fixing a 1NF violation after
-- the fact needs outside knowledge the table alone doesn't have.
insert into staging.flat_sales_1nf
  (order_id, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity)
values
  -- ORD-1050 (Omar Farooq): 'Notebook, Stapler, Whiteboard Marker' @ one
  -- ambiguous price of 3.50 for all three, quantity 3. Restated at each
  -- product's real catalog price, one unit each.
  ('ORD-1050', '2026-03-14', 'Omar Farooq', 'omar.farooq@example.com', 'Lahore', 'Notebook',          'Stationery', 3.50, 1),
  ('ORD-1050', '2026-03-14', 'Omar Farooq', 'omar.farooq@example.com', 'Lahore', 'Stapler',            'Stationery', 6.00, 1),
  ('ORD-1050', '2026-03-14', 'Omar Farooq', 'omar.farooq@example.com', 'Lahore', 'Whiteboard Marker',  'Stationery', 1.75, 1),
  -- ORD-1051 (Mariam Fiaz): 'Desk Lamp, Coffee Mug' @ 18.00 (Desk Lamp's
  -- own price), quantity 2.
  ('ORD-1051', '2026-07-22', 'Mariam Fiaz', 'mariam.fiaz@example.com', 'Faisalabad', 'Desk Lamp',  'Furniture',       18.00, 1),
  ('ORD-1051', '2026-07-22', 'Mariam Fiaz', 'mariam.fiaz@example.com', 'Faisalabad', 'Coffee Mug', 'Office Supplies', 4.00,  1),
  -- ORD-1052 (Nadia Yousaf): 'Wireless Mouse, USB-C Hub, Mechanical
  -- Keyboard' @ 14.00 (Wireless Mouse's own price), quantity 3.
  ('ORD-1052', '2026-10-30', 'Nadia Yousaf', 'nadia.yousaf@example.com', 'Rawalpindi', 'Wireless Mouse',      'Electronics', 14.00, 1),
  ('ORD-1052', '2026-10-30', 'Nadia Yousaf', 'nadia.yousaf@example.com', 'Rawalpindi', 'USB-C Hub',           'Electronics', 19.99, 1),
  ('ORD-1052', '2026-10-30', 'Nadia Yousaf', 'nadia.yousaf@example.com', 'Rawalpindi', 'Mechanical Keyboard', 'Electronics', 45.00, 1);
