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

"""The Apache Pulsar source profile.

How DataHub's Pulsar source maps to the streaming category:

  Pulsar                        DataHub                      Knowledge Catalog
  cluster / instance            no entity; the recipe's      streaming-cluster
                                `platform_instance`
  tenant                        no entity; parsed from the   streaming-tenant
                                topic URN                    (synthesized)
  namespace                     no entity; parsed from the   streaming-namespace
                                topic URN                    (synthesized)
  topic                         dataset, sub-type `Topic`    streaming-topic
  persistence, schema name      topic URN + schemaMetadata   `topic-config`
    & schema format
  value schema fields,          schemaMetadata.fields +      `schema` (1P)
    defaults & enums            platformSchema
  schema doc                    datasetProperties.desc
  `entrySource.description`
  schema namespace, version,    platformSchema +             `source-metadata`
    schema properties           datasetProperties.custom

DataHub's Pulsar source emits dataset entities for topics only (no container
entities for tenants or namespaces), and emits `datasetProperties` only when a
topic has a schema. Tenant and namespace entries are therefore synthesized from
the extracted topics, and the topic's domain, tenant, namespace, and local name
are parsed from its URN.
"""

from collections.abc import Mapping, Sequence
import re
from typing import Any

from kc_connector.categories import streaming
from kc_connector.core import model
from kc_connector.profiles import streaming_schema

_TOPIC_SUB_TYPE = "Topic"
_URN_PREFIX = "urn:li:dataset:(urn:li:dataPlatform:pulsar,"
_PERSISTENCE_MAP: Mapping[str, str] = {
    "persistent": "PERSISTENT",
    "non-persistent": "NON_PERSISTENT",
}
_RESERVED_SCHEMA_PROPS = frozenset({
    "schema_type",
    "schema_version",
    "partitioned",
    "schema_namespace",
    "schema_fields_omitted",
    "description_omitted_chars",
})

_NO_SCHEMA_WARNING_MESSAGE = (
    "Failed to get schema from schema registry; the topic is either"
    " schema-less or no messages have been written to the topic yet"
)
_UNSUPPORTED_SCHEMA_WARNING_MESSAGE = (
    "Parsing Pulsar schema type is currently not implemented"
)
_DOMAIN_TOPIC_RE = re.compile(
    r"^(persistent|non-persistent)://([^/]+)/([^/]+)/([^/]+)$"
)


class PulsarProfile(model.Profile):
  """DataHub's `pulsar` source."""

  source_type = "pulsar"
  platform = "pulsar"
  category = streaming.MAPPING
  levels = (
      streaming.CLUSTER,
      streaming.TENANT,
      streaming.NAMESPACE,
      streaming.TOPIC,
  )
  # Upper case, like the systems of the managed connectors (`DATABRICKS`).
  entry_source_system = "PULSAR"
  properties_system = "PULSAR"
  fqn_system = "pulsar"
  key_setting = "platform_instance"
  recipe_settings = (
      "platform_instance",
      "service_url",
      "web_service_url",
  )
  connector_only_settings = ("service_url",)
  # DataHub quotes `env` in dataset URNs; `tenants` is a list of Pulsar tenant
  # names, never a secret.
  printable_settings = ("env", "tenants")
  recipe_rules = (
      model.RecipeRule(
          setting="exclude_individual_partitions",
          allowed=(True,),
          required=False,
          reason=(
              "with it disabled the extractor emits each partition of a"
              " partitioned topic as its own dataset"
          ),
      ),
      model.RecipeRule(
          setting="domain",
          allowed=(),
          required=False,
          reason="domain assignments are not imported to Knowledge Catalog",
      ),
  )
  normal_warnings = (
      model.WarningRule(
          title=None,
          message=_NO_SCHEMA_WARNING_MESSAGE,
          meaning=(
              "a topic has no schema registered in Pulsar and is imported"
              " without schema aspects"
          ),
      ),
      model.WarningRule(
          title=None,
          message=_UNSUPPORTED_SCHEMA_WARNING_MESSAGE,
          meaning=(
              "a topic uses a Pulsar schema type that the extractor does not"
              " parse into fields; the topic is imported with its schema"
              " format and without schema fields"
          ),
      ),
  )
  aspects_read = frozenset({
      "subTypes",
      "datasetProperties",
      "schemaMetadata",
  })

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    raw_service = settings.get("service_url")
    if isinstance(raw_service, str) and raw_service.strip():
      host = _fqn_service_host(raw_service)
    else:
      host = streaming_schema.fqn_host_from_url(settings.get("web_service_url"))
    return model.SourceObject(
        level=streaming.CLUSTER,
        name=key,
        native_type="CLUSTER",
        properties={},
        fqn_name=host,
        omit_fqn=host is None,
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    platform_instance = settings.get("platform_instance")
    if not isinstance(platform_instance, str) or not platform_instance:
      return model.Conversion(
          objects=(),
          problems=tuple(
              model.Problem(
                  entity.urn,
                  "platform_instance is required to parse Pulsar topic URNs",
              )
              for entity in entities
          ),
      )

    tenants: dict[str, model.SourceObject] = {}
    namespaces: dict[tuple[str, str], model.SourceObject] = {}
    topics: list[model.SourceObject] = []
    problems: list[model.Problem] = []

    for entity in entities:
      if entity.entity_type != "dataset":
        problems.append(
            model.Problem(
                entity.urn,
                f"entities of type {entity.entity_type!r} are not known to"
                " come from the Pulsar extractor",
            )
        )
        continue
      result = _topic(entity, platform_instance)
      if isinstance(result, model.Problem):
        problems.append(result)
        continue
      tenant, namespace, topic_obj = result
      tenant_urn = _tenant_urn(tenant)
      if tenant not in tenants:
        tenants[tenant] = model.SourceObject(
            level=streaming.TENANT,
            name=tenant,
            native_type="TENANT",
            properties={},
            urn=tenant_urn,
            synthetic=True,
        )
      ns_key = (tenant, namespace)
      if ns_key not in namespaces:
        namespaces[ns_key] = model.SourceObject(
            level=streaming.NAMESPACE,
            name=namespace,
            native_type="NAMESPACE",
            properties={},
            urn=_namespace_urn(tenant, namespace),
            parent_urn=tenant_urn,
            synthetic=True,
        )
      topics.append(topic_obj)

    objects = (
        tuple(tenants.values()) + tuple(namespaces.values()) + tuple(topics)
    )
    return model.Conversion(objects=objects, problems=tuple(problems))


def _fqn_service_host(url: Any) -> str | None:
  """Returns the first non-loopback `host[:port]` from a Pulsar service URL."""
  if not isinstance(url, str) or not url.strip():
    return None
  raw = url.strip()
  scheme, sep, rest = raw.partition("://")
  candidates = rest.split(",") if sep else raw.split(",")
  for part in candidates:
    candidate = part.strip()
    if not candidate:
      continue
    target = (
        candidate
        if "://" in candidate
        else f"{scheme if sep and scheme else 'pulsar'}://{candidate}"
    )
    host = streaming_schema.fqn_host_from_url(target)
    if host is not None:
      return host
  return None


def _tenant_urn(tenant: str) -> str:
  return f"synthetic:pulsar:tenant:{tenant}"


def _namespace_urn(tenant: str, namespace: str) -> str:
  return f"synthetic:pulsar:namespace:{tenant}/{namespace}"


def _parse_topic_urn(
    urn: str, platform_instance: str
) -> tuple[str, str, str, str] | str:
  """Parses `(domain, tenant, namespace, topic)` from a Pulsar dataset URN."""
  if not urn.startswith(_URN_PREFIX) or not urn.endswith(")"):
    return "the URN is not a Pulsar dataset URN"
  body = urn[len(_URN_PREFIX) : -1]
  name_part, sep, _ = body.rpartition(",")
  if not sep or not name_part:
    return "the Pulsar dataset URN has no environment suffix"
  prefix = f"{platform_instance}."
  if not name_part.startswith(prefix):
    return (
        f"the dataset name {name_part!r} does not start with"
        f" platform_instance prefix {prefix!r}"
    )
  fullname = name_part[len(prefix) :]
  match = _DOMAIN_TOPIC_RE.fullmatch(fullname)
  if match is None:
    return (
        f"the Pulsar topic name {fullname!r} does not have the form"
        " '{persistent|non-persistent}://{tenant}/{namespace}/{topic}'"
    )
  return match.group(1), match.group(2), match.group(3), match.group(4)


def _topic(
    entity: model.Entity, platform_instance: str
) -> tuple[str, str, model.SourceObject] | model.Problem:
  """Maps one Pulsar dataset entity to `(tenant, namespace, SourceObject)`."""
  sub_types = entity.aspects.get("subTypes", {}).get("typeNames")
  if sub_types != [_TOPIC_SUB_TYPE]:
    return model.Problem(
        entity.urn,
        f"the dataset has sub-types {sub_types!r}; the Pulsar extractor is"
        f" known to emit only [{_TOPIC_SUB_TYPE!r}]",
    )

  parsed_urn = _parse_topic_urn(entity.urn, platform_instance)
  if isinstance(parsed_urn, str):
    return model.Problem(entity.urn, parsed_urn)
  domain, tenant, namespace, topic_name = parsed_urn

  dataset = entity.aspects.get("datasetProperties", {})
  custom = dataset.get("customProperties")
  if not isinstance(custom, dict):
    custom = {}

  raw_description = dataset.get("description")
  description = (
      raw_description.strip()
      if isinstance(raw_description, str) and raw_description.strip()
      else None
  )

  is_partitioned = streaming_schema.parse_bool(custom.get("partitioned"))
  native_type = "PARTITIONED_TOPIC" if is_partitioned else "TOPIC"

  properties: dict[str, str] = {}
  schema_version = custom.get("schema_version")
  if isinstance(schema_version, str) and schema_version.strip():
    properties["schema_version"] = schema_version.strip()
  for key, value in sorted(custom.items()):
    if key in _RESERVED_SCHEMA_PROPS:
      continue
    if isinstance(key, str) and isinstance(value, str) and key and value:
      properties[key] = value

  config_aspect: dict[str, Any] = {
      "persistence": _PERSISTENCE_MAP[domain],
  }
  schema: model.Schema | None = None
  column_tag_aspects: dict[str, dict[str, Any]] = {}
  if "schemaMetadata" in entity.aspects:
    schema_metadata = entity.aspects["schemaMetadata"]
    raw_schema_name = schema_metadata.get("schemaName")
    value_subject = (
        raw_schema_name.strip()
        if isinstance(raw_schema_name, str) and raw_schema_name.strip()
        else None
    )
    parsed = streaming_schema.parse_schema(
        schema_metadata,
        schema_registry="PULSAR",
        value_subject=value_subject,
        emit_when_empty_fields=True,
        parse_json_as_avro_when_record=True,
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

  aspects: dict[str, dict[str, Any]] = {
      streaming.TOPIC_CONFIG_ASPECT: config_aspect,
  }
  aspects.update(column_tag_aspects)

  obj = model.SourceObject(
      level=streaming.TOPIC,
      name=f"{domain}:{topic_name}",
      display_name=topic_name,
      fqn_name=topic_name,
      fqn_subtype="non-persistent" if domain == "non-persistent" else None,
      native_type=native_type,
      properties=properties,
      urn=entity.urn,
      parent_urn=_namespace_urn(tenant, namespace),
      schema=schema,
      aspects=aspects,
      description=description,
  )
  return tenant, namespace, obj
