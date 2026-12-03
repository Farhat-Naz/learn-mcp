-- Second Normal Form: every non-key column must depend on the WHOLE key,
-- not just part of it. staging.flat_sales_1nf's natural key is the pair
-- (order_id, product_name) — that's what makes each row unique now that
-- 1NF split the crammed cells. But customer_name, customer_email and
-- customer_city depend only on order_id (an order has one customer no
-- matter how many products are on it) — that's a partial dependency, the
-- exact thing 2NF forbids. The same customer fields the earlier walkthrough
-- used to demonstrate the update anomaly are the columns breaking 2NF here.
--
-- Fix: split the order-level facts (one row per order) from the
-- product-line facts (one row per order+product). product_category and
-- unit_price stay embedded in order_items_2nf for now — they depend on
-- product_name, not on the (order_id, product_name) key as a whole, which
-- is a transitive dependency 3NF fixes next, not a 2NF problem.
create table staging.orders_2nf (
  order_id text primary key,
  order_date date not null,
  customer_name text not null,
  customer_email text not null,
  customer_city text not null
);

create table staging.order_items_2nf (
  order_id text not null references staging.orders_2nf (order_id),
  product_name text not null,
  product_category text not null,
  unit_price numeric(10, 2) not null,
  quantity integer not null,
  primary key (order_id, product_name)
);

-- One row per order_id: DISTINCT is safe here only because every row for
-- a given order_id already carries the same customer fields (true by
-- construction — 1NF only split products, never customers).
insert into staging.orders_2nf (order_id, order_date, customer_name, customer_email, customer_city)
select distinct order_id, order_date, customer_name, customer_email, customer_city
from staging.flat_sales_1nf;

insert into staging.order_items_2nf (order_id, product_name, product_category, unit_price, quantity)
select order_id, product_name, product_category, unit_price, quantity
from staging.flat_sales_1nf;
