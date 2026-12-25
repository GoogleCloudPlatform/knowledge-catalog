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

"""The Kafka source profile.

How DataHub's Kafka source maps to the streaming category:

  Kafka                         DataHub                      Knowledge Catalog
  cluster                       no entity; the recipe's      streaming-cluster
                                `platform_instance`
  topic                         dataset, sub-type `Topic`    streaming-topic
  topic partitions, configs,    datasetProperties custom +   `topic-config`
    registry, formats & keys    schemaMetadata
  value schema fields,          schemaMetadata.fields +      `schema` (1P)
    defaults & enums            platformSchema
  schema namespace, package     platformSchema +             `source-metadata`
    & external URL              datasetProperties
  Avro record & field tags      globalTags                   `business-tags` &
                                                             `business-tags@Schema.<field>`

Tag entities (`urn:li:tag:...`) emitted alongside Avro record/field tags are
skipped; topic-level tags are read from each dataset's `globalTags` aspect and
field-level tags from each field's `globalTags` aspect.
"""

from collections.abc import Mapping, Sequence
import ipaddress
from typing import Any
import urllib.parse

from kc_connector.categories import streaming
from kc_connector.core import model
from kc_connector.core import urls
from kc_connector.profiles import streaming_schema

_TOPIC_SUB_TYPE = "Topic"

_SCHEMALESS_WARNING_MESSAGE = (
    "The entity is either schema-less, or no messages have been written yet."
    " If this is unexpected, check the topic_subject_map and topic_naming"
    " related configs. Consider enabling 'schema_resolution.enabled' to"
    " automatically infer schema from message data."
)


class KafkaProfile(model.Profile):
  """DataHub's `kafka` source."""

  source_type = "kafka"
  platform = "kafka"
  category = streaming.MAPPING
  levels = (streaming.CLUSTER, streaming.TOPIC)
  # Upper case, like the systems of the managed connectors (`DATABRICKS`).
  entry_source_system = "KAFKA"
  properties_system = "KAFKA"
  fqn_system = "kafka"
  key_setting = "platform_instance"
  recipe_settings = (
      "platform_instance",
      "connection.bootstrap",
  )
  # DataHub quotes `env` in every dataset URN of its messages. It is one of
  # DataHub's fixed environment names, not a secret.
  printable_settings = ("env",)
  instance_less_entity_types = frozenset({"tag"})
  recipe_rules = (
      model.RecipeRule(
          setting="disable_topic_record_naming_strategy",
          allowed=(True,),
          required=True,
          reason=(
              "without it the extractor can attach another topic's schema"
              " when one topic name is a prefix of another"
          ),
      ),
      model.RecipeRule(
          setting="schema_resolution.enabled",
          allowed=(False,),
          required=False,
          reason=(
              "sampling messages reads topic data and copies sample values"
              " into field descriptions"
          ),
      ),
      model.RecipeRule(
          setting="profiling.enabled",
          allowed=(False,),
          required=False,
          reason="profiling reads topic messages",
      ),
      model.RecipeRule(
          setting="ingest_schemas_as_entities",
          allowed=(False,),
          required=False,
          reason="schema subjects are not imported as separate entries",
      ),
      model.RecipeRule(
          setting="confluent_catalog.enabled",
          allowed=(False,),
          required=False,
          reason="Confluent Stream Catalog metadata is not supported yet",
      ),
  )
  normal_warnings = (
      model.WarningRule(
          title=(
              "Unable to find a matching subject name for the topic in the"
              " schema registry"
          ),
          message=_SCHEMALESS_WARNING_MESSAGE,
          meaning=(
              "a topic has no matching schema in the schema registry and is"
              " imported without schema aspects"
          ),
      ),
  )
  aspects_read = frozenset({
      "subTypes",
      "datasetProperties",
      "schemaMetadata",
      "globalTags",
      "tagKey",
  })

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    bootstrap = _fqn_bootstrap(settings.get("connection.bootstrap"))
    return model.SourceObject(
        level=streaming.CLUSTER,
        name=key,
        native_type="CLUSTER",
        properties={},
        fqn_name=bootstrap,
        omit_fqn=bootstrap is None,
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    del settings  # Topic conversion uses only the entity's own aspects.
    objects: list[model.SourceObject] = []
    skipped: list[model.Skipped] = []
    problems: list[model.Problem] = []
    for entity in entities:
      if entity.entity_type == "tag":
        result = model.Skipped(entity.urn, "tag entity")
      elif entity.entity_type == "dataset":
        result = _topic(entity)
      else:
        result = model.Problem(
            entity.urn,
            f"entities of type {entity.entity_type!r} are not known to come"
            " from the Kafka extractor",
        )
      if isinstance(result, model.SourceObject):
        objects.append(result)
      elif isinstance(result, model.Skipped):
        skipped.append(result)
      else:
        problems.append(result)
    return model.Conversion(tuple(objects), tuple(skipped), tuple(problems))


def _fqn_bootstrap(bootstrap: Any) -> str | None:
  """Returns the first valid `host[:port]` for Kafka FQNs, or None.

  Each comma-separated address may carry a listener prefix such as
  `SASL_SSL://`. Only the host (IPv6 in brackets) and a valid port are kept:
  user info, paths, queries and fragments never reach the fully qualified
  name, and an address with an invalid port or a path is skipped. Loopback
  addresses are kept as they are (see the recipe template).

  Args:
    bootstrap: The recipe's `connection.bootstrap` setting.
  """
  if not isinstance(bootstrap, str):
    return None
  for part in bootstrap.split(","):
    candidate = part.strip()
    if not candidate:
      continue
    if "://" in candidate:
      candidate = candidate.split("://", 1)[1]
    if (
        candidate.count(":") > 1
        and not candidate.startswith("[")
        and "@" not in candidate
    ):
      # A bare IPv6 address without a port, such as `::1`.
      try:
        return f"[{ipaddress.IPv6Address(candidate)}]"
      except ValueError:
        continue
    try:
      parsed = urllib.parse.urlsplit(f"kafka://{candidate}")
      hostname = parsed.hostname
      port = parsed.port
    except ValueError:
      continue
    if not hostname or parsed.path or parsed.query or parsed.fragment:
      continue
    # The host as written (`hostname` would lowercase it), without user info
    # and port; an IPv6 address keeps its brackets.
    host = parsed.netloc.rpartition("@")[2]
    if port is not None or host.endswith(":"):
      host = host[: host.rfind(":")]
    return f"{host}:{port}" if port is not None else host
  return None


def _topic(entity: model.Entity) -> model.SourceObject | model.Problem:
  """Maps a Kafka dataset entity to a streaming topic."""
  sub_types = entity.aspects.get("subTypes", {}).get("typeNames")
  if sub_types != [_TOPIC_SUB_TYPE]:
    return model.Problem(
        entity.urn,
        f"the dataset has sub-types {sub_types!r}; the Kafka extractor is"
        f" known to emit only [{_TOPIC_SUB_TYPE!r}]",
    )
  dataset = entity.aspects.get("datasetProperties", {})
  name = dataset.get("name")
  if not isinstance(name, str) or not name:
    return model.Problem(entity.urn, "the dataset has no name")

  custom = dataset.get("customProperties")
  if not isinstance(custom, dict):
    custom = {}

  raw_description = dataset.get("description")
  description = (
      raw_description.strip()
      if isinstance(raw_description, str) and raw_description.strip()
      else None
  )

  properties: dict[str, str] = {}
  external_url = urls.sanitize_external_url(dataset.get("externalUrl"))
  if external_url is not None:
    properties["externalUrl"] = external_url
  aspects: dict[str, dict[str, Any]] = {}

  config_aspect = _topic_config_aspect(custom)
  if isinstance(config_aspect, str):
    return model.Problem(entity.urn, config_aspect)

  schema: model.Schema | None = None
  column_tag_aspects: dict[str, dict[str, Any]] = {}
  if "schemaMetadata" in entity.aspects:
    subject = custom.get("Schema Name")
    parsed = streaming_schema.parse_schema(
        entity.aspects["schemaMetadata"],
        schema_registry="CONFLUENT_SCHEMA_REGISTRY",
        value_subject=subject if isinstance(subject, str) and subject else None,
    )
    if isinstance(parsed, str):
      return model.Problem(entity.urn, parsed)
    if parsed is not None:
      schema = parsed.schema
      config_aspect.update(parsed.schema_config)
      if parsed.schema_namespace is not None:
        properties["schema_namespace"] = parsed.schema_namespace
      column_tag_aspects = parsed.column_tag_aspects
      if description is None and parsed.document_description is not None:
        description = parsed.document_description
    elif description is None:
      description = streaming_schema.document_description(
          entity.aspects["schemaMetadata"]
      )

  if config_aspect:
    aspects[streaming.TOPIC_CONFIG_ASPECT] = config_aspect

  tags = streaming_schema.extract_tags(entity.aspects.get("globalTags"))
  if tags:
    aspects[streaming.BUSINESS_TAGS_ASPECT] = {
        "tags": [{"tagKey": tag, "tagValue": ""} for tag in tags]
    }
  aspects.update(column_tag_aspects)

  return model.SourceObject(
      level=streaming.TOPIC,
      name=name,
      native_type="TOPIC",
      properties=properties,
      urn=entity.urn,
      schema=schema,
      aspects=aspects,
      description=description,
  )


def _topic_config_aspect(custom: Mapping[str, Any]) -> dict[str, Any] | str:
  """Builds `topic-config` from topic partition, replication, and config keys."""
  data: dict[str, Any] = {}
  for source_key, field_name in (
      ("Partitions", "partitionCount"),
      ("Replication Factor", "replicationFactor"),
      ("retention.ms", "retentionMs"),
      ("retention.bytes", "retentionBytes"),
      ("min.insync.replicas", "minInSyncReplicas"),
      ("max.message.bytes", "maxMessageBytes"),
  ):
    if source_key in custom:
      value = streaming_schema.parse_int(custom[source_key])
      if value is None:
        return (
            f"the topic config {source_key!r} is {custom[source_key]!r},"
            " not an integer"
        )
      data[field_name] = value
  if "cleanup.policy" in custom:
    raw_policy = custom["cleanup.policy"]
    if not isinstance(raw_policy, str) or not raw_policy.strip():
      return f"the topic config 'cleanup.policy' is {raw_policy!r}, not text"
    data["cleanupPolicy"] = _cleanup_policy_enum(raw_policy)
    data["nativeCleanupPolicy"] = raw_policy.strip()
  if "unclean.leader.election.enable" in custom:
    raw_bool = custom["unclean.leader.election.enable"]
    parsed_bool = streaming_schema.parse_bool(raw_bool)
    if parsed_bool is None:
      return (
          "the topic config 'unclean.leader.election.enable' is"
          f" {raw_bool!r}, not a boolean"
      )
    data["uncleanLeaderElection"] = parsed_bool
  return data


def _cleanup_policy_enum(raw_policy: str) -> str:
  parts = {
      part.strip().lower() for part in raw_policy.split(",") if part.strip()
  }
  if parts == {"delete"}:
    return "DELETE"
  if parts == {"compact"}:
    return "COMPACT"
  if parts == {"compact", "delete"}:
    return "COMPACT_DELETE"
  return "OTHER"
