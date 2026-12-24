# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""The database category: instance, database, optional schema, table, view.

Every database source uses these entry types and this entry ID pattern, so the
catalog looks the same for all of them:

  instance/{key}
  instance/{key}/schemas/{schema}
  instance/{key}/databases/{database}
  instance/{key}/databases/{database}/schemas/{schema}
  instance/{key}/databases/{database}/tables/{table}
  instance/{key}/databases/{database}/views/{view}
  instance/{key}/databases/{database}/schemas/{schema}/tables/{table}
  instance/{key}/databases/{database}/schemas/{schema}/views/{view}

`{key}` is the top-level key from the recipe. The other names are the names at
the source, encoded by the core (`import_items.encode_id_segment`).

Two-level index and document sources without a database tier (Elasticsearch)
place `schema` directly under `instance`. Three-level document and key-value
sources (MongoDB, Aerospike) use `instance`, `database` and `schema`.
Three-level tabular sources without schemas (Cassandra, MariaDB, TiDB) place
`table` and `view` directly under `database`. Four-level SQL sources
(TimescaleDB) place `table` and `view` under `schema`.
"""

import re

from kc_connector.core import model

INSTANCE = "instance"
DATABASE = "database"
SCHEMA = "schema"
TABLE = "table"
VIEW = "view"

SQL_ACCESS_ASPECT = "sql-access"

MAPPING = model.CategoryMapping(
    name="database",
    levels=(
        model.Level(
            INSTANCE,
            "database-instance",
            "instance",
            aspects=(),
            resource_segment="instances",
        ),
        model.Level(DATABASE, "database-database", "databases", aspects=()),
        model.Level(
            SCHEMA,
            "database-schema",
            "schemas",
            allowed_parents=(INSTANCE, DATABASE),
            aspects=(),
        ),
        model.Level(
            TABLE,
            "database-table",
            "tables",
            allowed_parents=(DATABASE, SCHEMA),
            aspects=(SQL_ACCESS_ASPECT,),
            required_aspects=(SQL_ACCESS_ASPECT,),
            schema_required=True,
        ),
        model.Level(
            VIEW,
            "database-view",
            "views",
            allowed_parents=(DATABASE, SCHEMA),
            aspects=(SQL_ACCESS_ASPECT,),
            required_aspects=(SQL_ACCESS_ASPECT,),
            schema_required=True,
        ),
    ),
    key_pattern=re.compile(r"[a-z0-9][a-z0-9_-]{0,62}"),
    properties_aspect="source-metadata",
    schema_aspect="schema",
    system_aspects=(SQL_ACCESS_ASPECT,),
)
