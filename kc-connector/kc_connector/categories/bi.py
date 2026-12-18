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

"""The BI category: instance, folder, dashboard, chart, dataset.

Every business intelligence source uses these entry types and this entry ID
pattern, so the catalog looks the same for all of them:

  instance/{key}
  instance/{key}/folders/{folder}
  instance/{key}/dashboards/{dashboard}
  instance/{key}/charts/{chart}
  instance/{key}/datasets/{dataset}

`{key}` is the top-level key from the recipe. The other names are the
identifiers that the source system gives its objects, where it has them, and
names otherwise.

A BI tool identifies an object within the whole instance and lets users move
it to another folder. An entry ID therefore names no folder (`IdScheme.FLAT`):
an object that is moved keeps its entry ID and its fully qualified name.
Knowledge Catalog cannot change the parent of an entry in place, so under
`IdScheme.FLAT` the `parentEntry` and the ancestors of every object name only
the instance entry; the folder or dashboard that holds an object is not part
of its entry ID. A folder can hold folders. A chart or a dataset is under a
folder or, in a source where it belongs to one dashboard, under that dashboard.
A name that is not an identifier is cut down to a readable form with a hash
(`IdEncoding.SLUG`).

A dashboard shows charts and a chart reads datasets. Each such reference is an
entry link of the type `reference`, which Knowledge Catalog can follow from
either entry.

Only `source-metadata` is required on the entry types. Every other aspect is
optional and sent only when the extraction gave it, so that Knowledge Catalog
keeps the last value of an aspect whose part failed.
"""

import re

from kc_connector.core import model

INSTANCE = "instance"
FOLDER = "folder"
DASHBOARD = "dashboard"
CHART = "chart"
DATASET = "dataset"

# The optional aspect types of the category. Their IDs name the concept and
# carry no category prefix, so that other categories share them.
CHART_ASPECT = "chart"
DATASET_MODEL_ASPECT = "dataset-model"
SOURCE_CERTIFICATION_ASPECT = "source-certification"
BUSINESS_TAGS_ASPECT = "business-tags"
# Knowledge Catalog's own aspect type for the owners of an entry.
CONTACTS_ASPECT = "contacts"

_SHARED = (BUSINESS_TAGS_ASPECT, SOURCE_CERTIFICATION_ASPECT, CONTACTS_ASPECT)

MAPPING = model.CategoryMapping(
    name="bi",
    levels=(
        model.Level(
            INSTANCE,
            "bi-instance",
            "instance",
            aspects=(),
            resource_segment="instances",
        ),
        model.Level(
            FOLDER,
            "bi-folder",
            "folders",
            allowed_parents=(INSTANCE, FOLDER),
            aspects=_SHARED,
        ),
        model.Level(
            DASHBOARD,
            "bi-dashboard",
            "dashboards",
            allowed_parents=(INSTANCE, FOLDER),
            aspects=_SHARED,
        ),
        model.Level(
            CHART,
            "bi-chart",
            "charts",
            allowed_parents=(INSTANCE, FOLDER, DASHBOARD),
            aspects=(CHART_ASPECT, *_SHARED),
        ),
        model.Level(
            DATASET,
            "bi-dataset",
            "datasets",
            allowed_parents=(INSTANCE, FOLDER, DASHBOARD),
            aspects=(DATASET_MODEL_ASPECT, *_SHARED),
        ),
    ),
    key_pattern=re.compile(r"[a-z0-9][a-z0-9_-]{0,62}"),
    properties_aspect="source-metadata",
    schema_aspect="schema",
    extra_aspects=(
        CHART_ASPECT,
        DATASET_MODEL_ASPECT,
        SOURCE_CERTIFICATION_ASPECT,
        BUSINESS_TAGS_ASPECT,
    ),
    id_scheme=model.IdScheme.FLAT,
    id_encoding=model.IdEncoding.SLUG,
    resource_with_project=True,
    system_aspects=(CONTACTS_ASPECT,),
    link_type="reference",
)
