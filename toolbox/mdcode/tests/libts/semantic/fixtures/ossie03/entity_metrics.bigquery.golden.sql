CREATE OR REPLACE PROPERTY GRAPH `acme.sales.sales`
NODE TABLES (
  `acme.sales.orders` AS orders
    KEY(order_id)
    PROPERTIES(
      order_id AS id,
      amount_usd AS amount,
      amount_usd,
      gross,
      order_id,
      MEASURE(SUM(amount_usd)) AS total_amount,
      MEASURE(SUM(gross)) AS total_gross,
      MEASURE((SUM(amount_usd)) / COUNT(order_id)) AS amount_per_order
    )
);

-- warnings --
-- (none)
