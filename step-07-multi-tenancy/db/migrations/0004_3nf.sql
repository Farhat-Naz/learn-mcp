-- Third Normal Form: no non-key column may depend on another non-key
-- column (a transitive dependency). In staging.order_items_2nf,
-- product_category and unit_price (the catalog price) depend on
-- product_name, not on the (order_id, product_name) key itself — ask
-- "what determines this column?" and the honest answer is "the product,"
-- not "the order line." Likewise in staging.orders_2nf, customer_email and
-- customer_city depend on customer_name, not on order_id. Both are fixed
-- the same way: pull the dependent facts out into their own table, keyed
-- by the thing they actually depend on.
--
-- This migration also introduces real multi-tenancy (book lesson 19.7),
-- which the staging.* walkthrough tables deliberately never had: every
-- table here carries org_id in its primary key and in every foreign key,
-- so one company's rows can never collide with, or be joined into,
-- another's — even accidentally. These are the lasting tables; the
-- staging.* ones stay only for the walkthrough and for compare_designs
-- (prompt 6) to query directly.
create schema if not exists app;

create table app.categories (
  org_id text not null,
  category_id integer generated always as identity,
  name text not null,
  primary key (org_id, category_id),
  unique (org_id, name)
);

create table app.products (
  org_id text not null,
  product_id integer generated always as identity,
  category_id integer not null,
  name text not null,
  -- The catalog price: what a product currently sells for. Not the same
  -- column as order_items.unit_price below — see the comment there.
  price numeric(10, 2) not null check (price > 0),
  primary key (org_id, product_id),
  unique (org_id, name),
  foreign key (org_id, category_id) references app.categories (org_id, category_id)
);

create table app.customers (
  org_id text not null,
  customer_id integer generated always as identity,
  name text not null,
  email text not null,
  city text not null,
  primary key (org_id, customer_id),
  unique (org_id, email)
);

create table app.orders (
  org_id text not null,
  order_id text not null,
  order_date date not null,
  customer_id integer not null,
  primary key (org_id, order_id),
  foreign key (org_id, customer_id) references app.customers (org_id, customer_id)
);

create table app.order_items (
  org_id text not null,
  order_id text not null,
  product_id integer not null,
  -- Deliberately duplicated from app.products.price at the moment of sale
  -- — "the copy we keep on purpose" (outline item 5). A product's catalog
  -- price can change later; an old order's own total must keep reflecting
  -- what the customer actually paid then, not whatever the product costs
  -- today. Collapsing this into one shared price column would silently
  -- rewrite every past order's total each time the catalog price changes
  -- — correct normalization removes *redundant* copies, not every copy,
  -- and this one records a historical fact a join could never recover.
  unit_price numeric(10, 2) not null check (unit_price > 0),
  quantity integer not null check (quantity > 0),
  primary key (org_id, order_id, product_id),
  foreign key (org_id, order_id) references app.orders (org_id, order_id),
  foreign key (org_id, product_id) references app.products (org_id, product_id)
);
