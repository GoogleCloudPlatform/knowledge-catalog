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

"""The lakehouse, metastore and object storage category.

Every lakehouse source uses these entry types and this entry ID pattern, so the
catalog looks the same across catalog-plane and storage-plane sources:

  instance/{key}
  instance/{key}/catalogs/{c1}[/catalogs/{c2}]
  instance/{key}[/catalogs/...]/namespaces/{namespace}
  instance/{key}[/catalogs/...]/namespaces/{namespace}/tables/{table}
  instance/{key}[/catalogs/...]/namespaces/{namespace}/views/{view}
  instance/{key}/tables/{path}
  instance/{key}/buckets/{bucket}
  instance/{key}/buckets/{bucket}/filesets/{path}

`{key}` is the top-level key (`platform_instance`) from the recipe. Other names
are encoded by the core (`import_items.encode_id_segment`).

Only `source-metadata` is required on the entry types. Every other aspect is
optional and sent only when its part of the extraction delivered it, so that
Knowledge Catalog keeps the last good value of an aspect whose part failed.
"""

import re

from kc_connector.core import model

INSTANCE = "instance"
CATALOG = "catalog"
SUBCATALOG = "subcatalog"
NAMESPACE = "namespace"
TABLE = "table"
VIEW = "view"
BUCKET = "bucket"
FILESET = "fileset"

# Connector-owned (L1) optional aspect types.
TABLE_DETAILS_ASPECT = "table-details"
DATA_LAYOUT_ASPECT = "data-layout"
TABLE_SNAPSHOT_ASPECT = "table-snapshot"
BUSINESS_TAGS_ASPECT = "business-tags"

# 1P system (L0) optional aspect types.
STORAGE_ASPECT = "storage"
CONTACTS_ASPECT = "contacts"

MAPPING = model.CategoryMapping(
    name="lakehouse",
    levels=(
        model.Level(
            INSTANCE,
            "lakehouse-instance",
            "instance",
            aspects=(),
            resource_segment="instances",
        ),
        model.Level(
            CATALOG,
            "lakehouse-catalog",
            "catalogs",
            allowed_parents=(INSTANCE,),
            aspects=(),
        ),
        model.Level(
            SUBCATALOG,
            "lakehouse-catalog",
            "catalogs",
            allowed_parents=(CATALOG,),
            aspects=(),
        ),
        model.Level(
            NAMESPACE,
            "lakehouse-namespace",
            "namespaces",
            allowed_parents=(INSTANCE, CATALOG, SUBCATALOG),
            aspects=(),
        ),
        model.Level(
            TABLE,
            "lakehouse-table",
            "tables",
            allowed_parents=(INSTANCE, NAMESPACE),
            aspects=(
                TABLE_DETAILS_ASPECT,
                DATA_LAYOUT_ASPECT,
                TABLE_SNAPSHOT_ASPECT,
                BUSINESS_TAGS_ASPECT,
                STORAGE_ASPECT,
                CONTACTS_ASPECT,
            ),
        ),
        model.Level(
            VIEW,
            "lakehouse-view",
            "views",
            allowed_parents=(NAMESPACE,),
            aspects=(
                BUSINESS_TAGS_ASPECT,
                CONTACTS_ASPECT,
            ),
        ),
        model.Level(
            BUCKET,
            "lakehouse-bucket",
            "buckets",
            allowed_parents=(INSTANCE,),
            aspects=(),
        ),
        model.Level(
            FILESET,
            "lakehouse-fileset",
            "filesets",
            allowed_parents=(BUCKET,),
            aspects=(
                DATA_LAYOUT_ASPECT,
                BUSINESS_TAGS_ASPECT,
                STORAGE_ASPECT,
            ),
        ),
    ),
    key_pattern=re.compile(r"[a-z0-9][a-z0-9_-]{0,62}"),
    properties_aspect="source-metadata",
    schema_aspect="schema",
    extra_aspects=(
        TABLE_DETAILS_ASPECT,
        DATA_LAYOUT_ASPECT,
        TABLE_SNAPSHOT_ASPECT,
        BUSINESS_TAGS_ASPECT,
    ),
    system_aspects=(
        STORAGE_ASPECT,
        CONTACTS_ASPECT,
    ),
    resource_with_project=True,
)
