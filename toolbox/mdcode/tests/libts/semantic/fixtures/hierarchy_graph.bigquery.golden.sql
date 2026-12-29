CREATE OR REPLACE PROPERTY GRAPH `sqlgen-testing.demo.people`
NODE TABLES (
  `sqlgen-testing.demo.customer` AS Customer
    KEY(id)
    DEFAULT LABEL
    PROPERTIES(
      id,
      loyalty_tier,
      city_id,
      full_name OPTIONS(extensions=[("label", "Full Name")]),
      email
    )
    LABEL Person
    PROPERTIES(
      id,
      full_name OPTIONS(extensions=[("label", "Full Name")]),
      email
    ),
  `sqlgen-testing.demo.manager` AS Manager
    KEY(id)
    DEFAULT LABEL
    PROPERTIES(
      id,
      team_size,
      department,
      full_name OPTIONS(extensions=[("label", "Full Name")]),
      email
    )
    LABEL Employee
    PROPERTIES(
      id,
      department,
      full_name OPTIONS(extensions=[("label", "Full Name")]),
      email
    )
    LABEL Person
    PROPERTIES(
      id,
      full_name OPTIONS(extensions=[("label", "Full Name")]),
      email
    ),
  `sqlgen-testing.demo.city` AS City
    KEY(id)
    PROPERTIES(
      id,
      city_name,
      MEASURE(COUNT(id)) AS total_cities OPTIONS(description="Number of cities")
    )
)
EDGE TABLES (
  `sqlgen-testing.demo.customer` AS livesIn
    KEY(id)
    SOURCE KEY(id) REFERENCES Customer(id)
    DESTINATION KEY(city_id) REFERENCES City(id)
    NO PROPERTIES
);

-- warnings --
-- entity 'Person' is a supertype in a class hierarchy; its metadata is dropped (a supertype is only a LABEL on its subtypes, and BigQuery accepts OPTIONS only on a table's DEFAULT LABEL)
-- entities 'Customer' and 'Manager' are multiple root node tables; GRAPH_EXPAND and BQ.SHOW_GRAPH_EXPAND_SCHEMA require a single root node table, so they fail on the graph and its measures cannot be read because only GRAPH_EXPAND reads them
