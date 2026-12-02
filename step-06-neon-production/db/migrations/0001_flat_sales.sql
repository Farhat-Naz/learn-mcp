-- Step 5, prompt 4: the flat spreadsheet Stockroom's customer exported
-- before using this server — one row per order line, with the customer's
-- and product's details repeated on every row instead of looked up from
-- their own tables. It is deliberately NOT normalized: no customers table,
-- no products table, no real primary key. That is the point — the
-- walkthrough in prompt 5 fixes each problem this table has, one normal
-- form at a time. It carries no org_id: it represents raw, pre-migration
-- data that doesn't belong to any tenant yet (contrast the normalized
-- tables from prompt 5 on, which do carry org_id on every row).
--
-- A few rows (see the comment near the bottom) pack several products into
-- one product_name/product_category cell, separated by commas, with a
-- single unit_price that cannot actually belong to all of them at once —
-- the clearest possible violation of First Normal Form's "one value per
-- cell" rule.
create schema if not exists staging;

create table staging.flat_sales (
  -- No natural key exists in a flat export like this (nothing here
  -- uniquely and meaningfully identifies a line), so row_id is an
  -- arbitrary surrogate, not a real primary key for "an order line."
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

insert into staging.flat_sales
  (order_id, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity)
values
  ('ORD-1001', '2025-12-05', 'Aisha Noor',      'aisha.noor@example.com',      'Lahore',      'Notebook',             'Stationery',      3.50,  1),
  ('ORD-1002', '2025-12-12', 'Bilal Ahmed',     'bilal.ahmed@example.com',     'Karachi',     'Stapler',              'Stationery',      6.00,  2),
  ('ORD-1003', '2025-12-19', 'Sana Tariq',      'sana.tariq@example.com',      'Islamabad',   'Printer Paper (Ream)', 'Stationery',      5.25,  3),
  ('ORD-1004', '2025-12-26', 'Usman Khalid',    'usman.khalid@example.com',    'Lahore',      'Whiteboard Marker',    'Stationery',      1.75,  1),
  ('ORD-1005', '2026-01-05', 'Mariam Fiaz',     'mariam.fiaz@example.com',     'Faisalabad',  'Desk Lamp',            'Furniture',       18.00, 2),
  ('ORD-1006', '2026-01-12', 'Hamza Riaz',      'hamza.riaz@example.com',      'Karachi',     'Office Chair',         'Furniture',       85.00, 3),
  ('ORD-1007', '2026-01-19', 'Zara Siddiqui',   'zara.siddiqui@example.com',   'Multan',      'Filing Cabinet',       'Furniture',       120.00,1),
  ('ORD-1008', '2026-01-26', 'Omar Farooq',     'omar.farooq@example.com',     'Lahore',      'Monitor Stand',        'Electronics',     22.50, 2),
  ('ORD-1009', '2026-02-05', 'Nadia Yousaf',    'nadia.yousaf@example.com',    'Rawalpindi',  'Wireless Mouse',       'Electronics',     14.00, 3),
  ('ORD-1010', '2026-02-12', 'Fahad Malik',     'fahad.malik@example.com',     'Karachi',     'Mechanical Keyboard',  'Electronics',     45.00, 1),
  ('ORD-1011', '2026-02-19', 'Talha Aziz',      'talha.aziz@example.com',      'Lahore',      'USB-C Hub',            'Electronics',     19.99, 2),
  ('ORD-1012', '2026-02-26', 'Aisha Noor',      'aisha.noor@example.com',      'Lahore',      'Coffee Mug',           'Office Supplies', 4.00,  3),
  ('ORD-1013', '2026-03-05', 'Bilal Ahmed',     'bilal.ahmed@example.com',     'Karachi',     'Notebook',             'Stationery',      3.50,  1),
  ('ORD-1014', '2026-03-12', 'Sana Tariq',      'sana.tariq@example.com',      'Islamabad',   'Stapler',              'Stationery',      6.00,  2),
  ('ORD-1015', '2026-03-19', 'Usman Khalid',    'usman.khalid@example.com',    'Lahore',      'Printer Paper (Ream)', 'Stationery',      5.25,  3),
  ('ORD-1016', '2026-03-26', 'Mariam Fiaz',     'mariam.fiaz@example.com',     'Faisalabad',  'Whiteboard Marker',    'Stationery',      1.75,  1),
  ('ORD-1017', '2026-04-05', 'Hamza Riaz',      'hamza.riaz@example.com',      'Karachi',     'Desk Lamp',            'Furniture',       18.00, 2),
  ('ORD-1018', '2026-04-12', 'Zara Siddiqui',   'zara.siddiqui@example.com',   'Multan',      'Office Chair',         'Furniture',       85.00, 3),
  ('ORD-1019', '2026-04-19', 'Omar Farooq',     'omar.farooq@example.com',     'Lahore',      'Filing Cabinet',       'Furniture',       120.00,1),
  ('ORD-1020', '2026-04-26', 'Nadia Yousaf',    'nadia.yousaf@example.com',    'Rawalpindi',  'Monitor Stand',        'Electronics',     22.50, 2),
  ('ORD-1021', '2026-05-05', 'Fahad Malik',     'fahad.malik@example.com',     'Karachi',     'Wireless Mouse',       'Electronics',     14.00, 3),
  ('ORD-1022', '2026-05-12', 'Talha Aziz',      'talha.aziz@example.com',      'Lahore',      'Mechanical Keyboard',  'Electronics',     45.00, 1),
  ('ORD-1023', '2026-05-19', 'Aisha Noor',      'aisha.noor@example.com',      'Lahore',      'USB-C Hub',            'Electronics',     19.99, 2),
  ('ORD-1024', '2026-05-26', 'Bilal Ahmed',     'bilal.ahmed@example.com',     'Karachi',     'Coffee Mug',           'Office Supplies', 4.00,  3),
  ('ORD-1025', '2026-06-05', 'Sana Tariq',      'sana.tariq@example.com',      'Islamabad',   'Notebook',             'Stationery',      3.50,  1),
  ('ORD-1026', '2026-06-12', 'Usman Khalid',    'usman.khalid@example.com',    'Lahore',      'Stapler',              'Stationery',      6.00,  2),
  ('ORD-1027', '2026-06-19', 'Mariam Fiaz',     'mariam.fiaz@example.com',     'Faisalabad',  'Printer Paper (Ream)', 'Stationery',      5.25,  3),
  ('ORD-1028', '2026-06-26', 'Hamza Riaz',      'hamza.riaz@example.com',      'Karachi',     'Whiteboard Marker',    'Stationery',      1.75,  1),
  ('ORD-1029', '2026-07-05', 'Zara Siddiqui',   'zara.siddiqui@example.com',   'Multan',      'Desk Lamp',            'Furniture',       18.00, 2),
  ('ORD-1030', '2026-07-12', 'Omar Farooq',     'omar.farooq@example.com',     'Lahore',      'Office Chair',         'Furniture',       85.00, 3),
  ('ORD-1031', '2026-07-19', 'Nadia Yousaf',    'nadia.yousaf@example.com',    'Rawalpindi',  'Filing Cabinet',       'Furniture',       120.00,1),
  ('ORD-1032', '2026-07-26', 'Fahad Malik',     'fahad.malik@example.com',     'Karachi',     'Monitor Stand',        'Electronics',     22.50, 2),
  ('ORD-1033', '2026-08-05', 'Talha Aziz',      'talha.aziz@example.com',      'Lahore',      'Wireless Mouse',       'Electronics',     14.00, 3),
  ('ORD-1034', '2026-08-12', 'Aisha Noor',      'aisha.noor@example.com',      'Lahore',      'Mechanical Keyboard',  'Electronics',     45.00, 1),
  ('ORD-1035', '2026-08-19', 'Bilal Ahmed',     'bilal.ahmed@example.com',     'Karachi',     'USB-C Hub',            'Electronics',     19.99, 2),
  ('ORD-1036', '2026-08-26', 'Sana Tariq',      'sana.tariq@example.com',      'Islamabad',   'Coffee Mug',           'Office Supplies', 4.00,  3),
  ('ORD-1037', '2026-09-05', 'Usman Khalid',    'usman.khalid@example.com',    'Lahore',      'Notebook',             'Stationery',      3.50,  1),
  ('ORD-1038', '2026-09-12', 'Mariam Fiaz',     'mariam.fiaz@example.com',     'Faisalabad',  'Stapler',              'Stationery',      6.00,  2),
  ('ORD-1039', '2026-09-19', 'Hamza Riaz',      'hamza.riaz@example.com',      'Karachi',     'Printer Paper (Ream)', 'Stationery',      5.25,  3),
  ('ORD-1040', '2026-09-26', 'Zara Siddiqui',   'zara.siddiqui@example.com',   'Multan',      'Whiteboard Marker',    'Stationery',      1.75,  1),
  ('ORD-1041', '2026-10-05', 'Omar Farooq',     'omar.farooq@example.com',     'Lahore',      'Desk Lamp',            'Furniture',       18.00, 2),
  ('ORD-1042', '2026-10-12', 'Nadia Yousaf',    'nadia.yousaf@example.com',    'Rawalpindi',  'Office Chair',         'Furniture',       85.00, 3),
  ('ORD-1043', '2026-10-19', 'Fahad Malik',     'fahad.malik@example.com',     'Karachi',     'Filing Cabinet',       'Furniture',       120.00,1),
  ('ORD-1044', '2026-10-26', 'Talha Aziz',      'talha.aziz@example.com',      'Lahore',      'Monitor Stand',        'Electronics',     22.50, 2),
  ('ORD-1045', '2026-11-05', 'Aisha Noor',      'aisha.noor@example.com',      'Lahore',      'Wireless Mouse',       'Electronics',     14.00, 3),
  ('ORD-1046', '2026-11-12', 'Bilal Ahmed',     'bilal.ahmed@example.com',     'Karachi',     'Mechanical Keyboard',  'Electronics',     45.00, 1),
  ('ORD-1047', '2026-11-19', 'Sana Tariq',      'sana.tariq@example.com',      'Islamabad',   'USB-C Hub',            'Electronics',     19.99, 2),
  ('ORD-1048', '2026-11-26', 'Usman Khalid',    'usman.khalid@example.com',    'Lahore',      'Coffee Mug',           'Office Supplies', 4.00,  3),
  -- Hira Shah appears in exactly one row — set up for the delete anomaly
  -- in the walkthrough: deleting this single row loses every fact this
  -- table ever knew about her as a customer, not just the order.
  ('ORD-1049', '2026-06-30', 'Hira Shah',       'hira.shah@example.com',       'Peshawar',    'Filing Cabinet',       'Furniture',       120.00,1),
  -- The next three rows pack several products into one cell (1NF
  -- violation): product_name and product_category list multiple items,
  -- but unit_price and quantity are single values that cannot correctly
  -- describe all of them — there is no way to tell from this row alone
  -- what each individual product actually cost or how many of it sold.
  ('ORD-1050', '2026-03-14', 'Omar Farooq',     'omar.farooq@example.com',     'Lahore',      'Notebook, Stapler, Whiteboard Marker',            'Stationery, Stationery, Stationery',          3.50,  3),
  ('ORD-1051', '2026-07-22', 'Mariam Fiaz',     'mariam.fiaz@example.com',     'Faisalabad',  'Desk Lamp, Coffee Mug',                            'Furniture, Office Supplies',                  18.00, 2),
  ('ORD-1052', '2026-10-30', 'Nadia Yousaf',    'nadia.yousaf@example.com',    'Rawalpindi',  'Wireless Mouse, USB-C Hub, Mechanical Keyboard',   'Electronics, Electronics, Electronics',       14.00, 3);
