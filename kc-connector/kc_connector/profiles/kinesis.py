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

"""The Amazon Kinesis Data Streams source profile.

How DataHub's Kinesis source maps to the streaming category:

  Amazon Kinesis                DataHub                      Knowledge Catalog
  account + region              no entity (plus one Region   streaming-cluster
                                container that is skipped)
                                (`source-metadata.region`)
  data stream                   dataset, sub-type `Stream`   streaming-topic
  shards, retention, status,    datasetProperties custom +   `topic-config`
    encryption & schema format  schemaMetadata
  Glue Schema Registry schema   schemaMetadata.fields +      `schema` (1P)
                                platformSchema
  AWS resource tags             globalTags (`Key:Value`)     `business-tags`
  Avro field tags               schemaMetadata.fields
  `business-tags@Schema.<field>`
                                jsonProps.tags

DataHub's Kinesis source emits one `Region` container per recipe; that region
becomes `source-metadata.region` on the cluster and on every stream, rather
than a separate hierarchy level. It also synthesizes the description
`"Kinesis Data Stream {name}"` on every stream, which is never copied: only
real documentation from a Glue Schema Registry Avro/JSON schema is written to
`entrySource.description`.
"""

from collections.abc import Mapping, Sequence
import re
from typing import Any

from kc_connector.categories import streaming
from kc_connector.core import model
from kc_connector.core import urls
from kc_connector.profiles import streaming_schema

_STREAM_SUB_TYPE = "Stream"
_REGION_SUB_TYPE = "Region"
_MS_PER_HOUR = 3_600_000

_STREAM_ARN_RE = re.compile(
    r"^arn:aws(?:-[a-z-]+)?:kinesis:([a-z0-9-]+):([0-9]{12}):stream/(.+)$"
)


class KinesisProfile(model.Profile):
  """DataHub's `kinesis` source (Kinesis Data Streams only)."""

  source_type = "kinesis"
  platform = "kinesis"
  category = streaming.MAPPING
  levels = (streaming.CLUSTER, streaming.TOPIC)
  # Upper case, like the systems of the managed connectors (`DATABRICKS`).
  entry_source_system = "KINESIS"
  properties_system = "KINESIS"
  fqn_system = "kinesis"
  key_setting = "platform_instance"
  recipe_settings = (
      "platform_instance",
      "aws_config.aws_region",
  )
  printable_settings = ("env",)
  instance_less_entity_types = frozenset({"tag"})
  recipe_rules = (
      model.RecipeRule(
          setting="include_streams",
          allowed=(True,),
          required=False,
          reason="this connector imports Kinesis Data Streams",
      ),
      model.RecipeRule(
          setting="include_firehose",
          allowed=(False,),
          required=True,
          reason=(
              "Amazon Data Firehose delivery streams are not supported by"
              " this connector"
          ),
      ),
  )
  normal_warnings = ()
  aspects_read = frozenset({
      "containerProperties",
      "subTypes",
      "datasetProperties",
      "schemaMetadata",
      "globalTags",
      "tagKey",
  })

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    raw_region = settings.get("aws_config.aws_region")
    region = (
        raw_region.strip()
        if isinstance(raw_region, str) and raw_region.strip()
        else None
    )
    return model.SourceObject(
        level=streaming.CLUSTER,
        name=key,
        native_type="CLUSTER",
        properties={},
        region=region,
        # Account ID comes from the extracted stream ARNs; `convert` supplies
        # `top_fqn_segments=(region, account_id)` and clears `omit_fqn`.
        omit_fqn=True,
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    raw_recipe_region = settings.get("aws_config.aws_region")
    recipe_region = (
        raw_recipe_region.strip()
        if isinstance(raw_recipe_region, str) and raw_recipe_region.strip()
        else None
    )

    objects: list[model.SourceObject] = []
    skipped: list[model.Skipped] = []
    problems: list[model.Problem] = []
    regions: set[str] = set()
    account_ids: set[str] = set()

    for entity in entities:
      if entity.entity_type == "tag":
        skipped.append(model.Skipped(entity.urn, "tag entity"))
        continue
      if entity.entity_type == "container":
        container_problem = _check_region_container(entity, recipe_region)
        if container_problem is not None:
          problems.append(container_problem)
        else:
          container_region = entity.aspects.get("containerProperties", {}).get(
              "name"
          )
          if isinstance(container_region, str) and container_region.strip():
            regions.add(container_region.strip())
          skipped.append(model.Skipped(entity.urn, "region container"))
        continue
      if entity.entity_type != "dataset":
        problems.append(
            model.Problem(
                entity.urn,
                f"entities of type {entity.entity_type!r} are not known to"
                " come from the Kinesis Data Streams extractor",
            )
        )
        continue

      result = _stream(entity, recipe_region)
      if isinstance(result, model.Problem):
        problems.append(result)
        continue
      stream_region, account_id, obj = result
      if stream_region is not None:
        regions.add(stream_region)
      if account_id is not None:
        account_ids.add(account_id)
      objects.append(obj)

    # A region can come from a Region container alone, so there may be no
    # stream to name in a problem.
    problem_urn = (
        objects[0].urn
        if objects
        else (entities[0].urn if entities else "")
    ) or ""
    if len(regions) > 1:
      problems.append(
          model.Problem(
              problem_urn,
              "streams come from more than one AWS region:"
              f" {', '.join(sorted(regions))}",
          )
      )
    if len(account_ids) > 1:
      problems.append(
          model.Problem(
              problem_urn,
              "streams come from more than one AWS account:"
              f" {', '.join(sorted(account_ids))}",
          )
      )

    resolved_region = recipe_region or (
        next(iter(regions)) if len(regions) == 1 else None
    )
    resolved_account = (
        next(iter(account_ids)) if len(account_ids) == 1 else None
    )
    if resolved_region and resolved_account:
      top_fqn_segments = (resolved_region, resolved_account)
      top_omit_fqn = False
    else:
      top_fqn_segments = None
      top_omit_fqn = True

    return model.Conversion(
        objects=tuple(objects),
        skipped=tuple(skipped),
        problems=tuple(problems),
        top_fqn_segments=top_fqn_segments,
        top_omit_fqn=top_omit_fqn,
        top_region=resolved_region,
    )


def _check_region_container(
    entity: model.Entity, recipe_region: str | None
) -> model.Problem | None:
  """Validates a Kinesis `Region` container entity."""
  sub_types = entity.aspects.get("subTypes", {}).get("typeNames")
  if sub_types != [_REGION_SUB_TYPE]:
    return model.Problem(
        entity.urn,
        f"the container has sub-types {sub_types!r}; the Kinesis extractor is"
        f" known to emit only [{_REGION_SUB_TYPE!r}]",
    )
  name = entity.aspects.get("containerProperties", {}).get("name")
  if not isinstance(name, str) or not name.strip():
    return model.Problem(entity.urn, "the region container has no name")
  if recipe_region and name.strip() != recipe_region:
    return model.Problem(
        entity.urn,
        f"the region container {name.strip()!r} does not match"
        f" aws_config.aws_region {recipe_region!r}",
    )
  return None


def _stream(
    entity: model.Entity, recipe_region: str | None
) -> tuple[str | None, str | None, model.SourceObject] | model.Problem:
  """Maps a Kinesis dataset entity to `(region, account_id, SourceObject)`."""
  sub_types = entity.aspects.get("subTypes", {}).get("typeNames")
  if sub_types != [_STREAM_SUB_TYPE]:
    return model.Problem(
        entity.urn,
        f"the dataset has sub-types {sub_types!r}; the Kinesis extractor is"
        f" known to emit only [{_STREAM_SUB_TYPE!r}]",
    )

  dataset = entity.aspects.get("datasetProperties", {})
  name = dataset.get("name")
  if not isinstance(name, str) or not name:
    return model.Problem(entity.urn, "the dataset has no name")

  custom = dataset.get("customProperties")
  if not isinstance(custom, dict):
    custom = {}

  arn_region: str | None = None
  account_id: str | None = None
  raw_arn = custom.get("stream_arn")
  if isinstance(raw_arn, str) and raw_arn.strip():
    arn_match = _STREAM_ARN_RE.fullmatch(raw_arn.strip())
    if arn_match is None:
      return model.Problem(
          entity.urn,
          f"stream_arn {raw_arn!r} does not match the AWS Kinesis stream ARN"
          " format",
      )
    arn_region, account_id, arn_stream_name = arn_match.groups()
    if arn_stream_name != name:
      return model.Problem(
          entity.urn,
          f"stream_arn stream name {arn_stream_name!r} does not match dataset"
          f" name {name!r}",
      )
    if recipe_region and arn_region != recipe_region:
      return model.Problem(
          entity.urn,
          f"stream_arn region {arn_region!r} does not match"
          f" aws_config.aws_region {recipe_region!r}",
      )

  region = arn_region or recipe_region

  properties: dict[str, str] = {}
  stream_mode = custom.get("stream_mode")
  if isinstance(stream_mode, str) and stream_mode.strip():
    properties["stream_mode"] = stream_mode.strip()
  external_url = urls.sanitize_external_url(dataset.get("externalUrl"))
  if external_url is not None:
    properties["externalUrl"] = external_url

  config_aspect = _topic_config_aspect(custom)
  if isinstance(config_aspect, str):
    return model.Problem(entity.urn, config_aspect)

  # DataHub synthesizes `description = "Kinesis Data Stream {name}"`; never
  # copy it. Only real schema documentation from Glue Schema Registry is used.
  description: str | None = None
  schema: model.Schema | None = None
  column_tag_aspects: dict[str, dict[str, Any]] = {}
  if "schemaMetadata" in entity.aspects:
    parsed = streaming_schema.parse_schema(
        entity.aspects["schemaMetadata"],
        schema_registry="GLUE_SCHEMA_REGISTRY",
        extract_field_tags_from_json_props=True,
    )
    if isinstance(parsed, str):
      return model.Problem(entity.urn, parsed)
    if parsed is not None:
      schema = parsed.schema
      config_aspect.update(parsed.schema_config)
      if parsed.schema_namespace is not None:
        properties["schema_namespace"] = parsed.schema_namespace
      column_tag_aspects = parsed.column_tag_aspects
      description = parsed.document_description
    else:
      description = streaming_schema.document_description(
          entity.aspects["schemaMetadata"]
      )

  aspects: dict[str, dict[str, Any]] = {}
  if config_aspect:
    aspects[streaming.TOPIC_CONFIG_ASPECT] = config_aspect

  tag_entries = _aws_tags(entity.aspects.get("globalTags"))
  if tag_entries:
    aspects[streaming.BUSINESS_TAGS_ASPECT] = {"tags": tag_entries}
  aspects.update(column_tag_aspects)

  obj = model.SourceObject(
      level=streaming.TOPIC,
      name=name,
      native_type="DATA_STREAM",
      properties=properties,
      urn=entity.urn,
      schema=schema,
      aspects=aspects,
      description=description,
      region=region,
  )
  return region, account_id, obj


def _topic_config_aspect(custom: Mapping[str, Any]) -> dict[str, Any] | str:
  """Builds `topic-config` from Kinesis stream description custom properties."""
  data: dict[str, Any] = {}
  if "shard_count" in custom:
    shards = streaming_schema.parse_int(custom["shard_count"])
    if shards is None or shards < 0:
      return (
          f"shard_count is {custom['shard_count']!r}, not a non-negative"
          " integer"
      )
    data["partitionCount"] = shards
  if "retention_hours" in custom:
    hours = streaming_schema.parse_int(custom["retention_hours"])
    if hours is None or hours < 0:
      return (
          f"retention_hours is {custom['retention_hours']!r}, not a"
          " non-negative integer"
      )
    data["retentionMs"] = hours * _MS_PER_HOUR
  if "stream_status" in custom:
    status = custom["stream_status"]
    if not isinstance(status, str) or not status.strip():
      return f"stream_status is {status!r}, not text"
    data["status"] = status.strip()
  if "encryption_type" in custom:
    encryption = custom["encryption_type"]
    if not isinstance(encryption, str) or not encryption.strip():
      return f"encryption_type is {encryption!r}, not text"
    data["encryption"] = encryption.strip()
  return data


def _aws_tags(global_tags: Any) -> list[dict[str, str]]:
  """Splits AWS `Key:Value` DataHub tags into `business-tags` entries."""
  raw_tags = streaming_schema.extract_tags(global_tags)
  tag_entries: list[dict[str, str]] = []
  seen: set[tuple[str, str]] = set()
  for raw in raw_tags:
    key, _, value = raw.partition(":")
    if not key:
      continue
    pair = (key, value)
    if pair in seen:
      continue
    seen.add(pair)
    tag_entries.append({"tagKey": key, "tagValue": value})
  return tag_entries
