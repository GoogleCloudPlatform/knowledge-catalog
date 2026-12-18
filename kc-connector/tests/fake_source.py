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

"""A made-up source with two levels, for tests of the core.

The core must work for a source that is not MongoDB and not a database. This
profile maps a `topic` entity to the second level of a two-level category and
skips entities of type `consumer`.
"""

from collections.abc import Mapping, Sequence
import re
from typing import Any

from kc_connector.core import model

CATEGORY = model.CategoryMapping(
    name="streaming",
    levels=(
        model.Level("cluster", "stream-cluster", "cluster"),
        model.Level("topic", "stream-topic", "topics"),
    ),
    key_pattern=re.compile(r"[a-z][a-z0-9-]{0,20}"),
    properties_aspect="source-metadata",
    schema_aspect="schema",
)


class StreamProfile(model.Profile):
  """The made-up source `stream`."""

  source_type = "stream"
  platform = "stream"
  category = CATEGORY
  entry_source_system = "Stream"
  properties_system = "STREAM"
  fqn_system = "custom:stream"
  key_setting = "platform_instance"
  recipe_settings = ("platform_instance", "region")
  recipe_rules = (
      model.RecipeRule(
          setting="read_messages",
          allowed=(False,),
          required=True,
          reason="the connector reads no messages",
      ),
  )
  normal_warnings = (
      model.WarningRule("Slow broker", "A broker answered late", "nothing"),
  )
  aspects_read = frozenset({"topicProperties"})

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    return model.SourceObject(
        level="cluster",
        name=key,
        native_type="CLUSTER",
        properties={"region": str(settings.get("region", ""))},
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    objects = []
    skipped = []
    problems = []
    for entity in entities:
      if entity.entity_type == "consumer":
        skipped.append(model.Skipped(entity.urn, "consumer group"))
      elif entity.entity_type == "topic":
        properties = entity.aspects.get("topicProperties", {})
        objects.append(
            model.SourceObject(
                level=properties.get("level", "topic"),
                name=properties.get("name", ""),
                native_type="TOPIC",
                properties={},
                urn=entity.urn,
                parent_urn=properties.get("parent"),
            )
        )
      else:
        problems.append(model.Problem(entity.urn, "not a topic"))
    return model.Conversion(tuple(objects), tuple(skipped), tuple(problems))


def topic_urn(name: str) -> str:
  """Returns the URN of a topic entity."""
  return f"urn:li:topic:{name}"
