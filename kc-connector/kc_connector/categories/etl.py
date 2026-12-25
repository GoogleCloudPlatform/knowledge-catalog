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

"""The ETL category: instance, containers, pipeline, task.

Every ETL/ELT and orchestration source uses these entry types and this entry
ID pattern, so the catalog looks the same for all of them:

  instance/{key}
  instance/{key}/containers/{container}[/containers/{container}]
  instance/{key}[/containers/...]/pipelines/{pipeline}
  instance/{key}[/containers/...]/pipelines/{pipeline}/tasks/{task}

`{key}` is the top-level key from the recipe. The other names are the names at
the source, encoded by the core (`import_items.encode_id_segment`). How many
container levels a source has is fixed by its profile: none, one or two. Only
groupings that the source treats as objects with their own identity are
containers; folders that can be moved are not, because an entry cannot change
its parent.

Only `source-metadata` is required on the entry types. Every other aspect is
optional and sent only when its part of the extraction gave it, so that
Knowledge Catalog keeps the last value of an aspect whose part failed.
"""

import re

from kc_connector.core import model

INSTANCE = "instance"
CONTAINER = "container"
SUBCONTAINER = "subcontainer"
PIPELINE = "pipeline"
TASK = "task"

# The optional aspect types of the category. Their IDs name the concept and
# carry no category prefix, so that other categories share them.
PIPELINE_ASPECT = "pipeline"
TASK_IO_ASPECT = "task-io"
SCHEDULE_ASPECT = "schedule"
RUN_SUMMARY_ASPECT = "run-summary"
TRANSFORM_LOGIC_ASPECT = "transform-logic"
BUSINESS_TAGS_ASPECT = "business-tags"

MAPPING = model.CategoryMapping(
    name="etl",
    levels=(
        model.Level(
            INSTANCE,
            "etl-instance",
            "instance",
            aspects=(BUSINESS_TAGS_ASPECT,),
            resource_segment="instances",
        ),
        model.Level(
            CONTAINER,
            "etl-container",
            "containers",
            allowed_parents=(INSTANCE,),
            aspects=(BUSINESS_TAGS_ASPECT,),
        ),
        model.Level(
            SUBCONTAINER,
            "etl-container",
            "containers",
            allowed_parents=(CONTAINER,),
            aspects=(BUSINESS_TAGS_ASPECT,),
        ),
        model.Level(
            PIPELINE,
            "etl-pipeline",
            "pipelines",
            allowed_parents=(INSTANCE, CONTAINER, SUBCONTAINER),
            aspects=(
                PIPELINE_ASPECT,
                SCHEDULE_ASPECT,
                RUN_SUMMARY_ASPECT,
                BUSINESS_TAGS_ASPECT,
            ),
        ),
        model.Level(
            TASK,
            "etl-task",
            "tasks",
            aspects=(
                TASK_IO_ASPECT,
                RUN_SUMMARY_ASPECT,
                TRANSFORM_LOGIC_ASPECT,
            ),
        ),
    ),
    key_pattern=re.compile(r"[a-z0-9][a-z0-9_-]{0,62}"),
    properties_aspect="source-metadata",
    schema_aspect=None,
    extra_aspects=(
        PIPELINE_ASPECT,
        TASK_IO_ASPECT,
        SCHEDULE_ASPECT,
        RUN_SUMMARY_ASPECT,
        TRANSFORM_LOGIC_ASPECT,
        BUSINESS_TAGS_ASPECT,
    ),
    resource_with_project=True,
)
