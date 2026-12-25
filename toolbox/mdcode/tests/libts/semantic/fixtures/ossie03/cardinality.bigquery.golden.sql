CREATE OR REPLACE PROPERTY GRAPH `p.d.cardinality_demo`
NODE TABLES (
  `p.d.customers` AS customers
    KEY(customer_id)
    PROPERTIES(
      customer_id AS id,
      cust_profile_id AS profileId,
      customer_name AS name
    ),
  `p.d.orders` AS orders
    KEY(order_id)
    PROPERTIES(
      order_id AS id,
      order_customer_id AS customerId,
      order_amount AS amount
    ),
  `p.d.profiles` AS profiles
    KEY(profile_id)
    PROPERTIES(
      profile_id AS id,
      member_tier AS tier
    )
)
EDGE TABLES (
  `p.d.orders` AS orders_to_customers
    KEY(order_id)
    SOURCE KEY(order_id) REFERENCES orders(order_id)
    DESTINATION KEY(order_customer_id) REFERENCES customers(customer_id)
    NO PROPERTIES,
  `p.d.orders` AS customers_to_orders
    KEY(order_id)
    SOURCE KEY(order_customer_id) REFERENCES customers(customer_id)
    DESTINATION KEY(order_id) REFERENCES orders(order_id)
    NO PROPERTIES,
  `p.d.customers` AS customers_to_profiles
    KEY(customer_id)
    SOURCE KEY(customer_id) REFERENCES customers(customer_id)
    DESTINATION KEY(cust_profile_id) REFERENCES profiles(profile_id)
    NO PROPERTIES
);

-- warnings --
-- (none)
