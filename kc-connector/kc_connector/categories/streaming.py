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

"""The streaming category: cluster, optional tenant/namespace, topic.

Every streaming source uses these entry types and this entry ID pattern, so the
catalog looks the same for all of them:

  cluster/{key}
  cluster/{key}/topics/{topic}
  cluster/{key}/tenants/{tenant}
  cluster/{key}/tenants/{tenant}/namespaces/{namespace}
  cluster/{key}/tenants/{tenant}/namespaces/{namespace}/topics/{topic}

`{key}` is the top-level key from the recipe. Kafka, Event Hubs and Kinesis
place topics directly under the cluster; Pulsar places tenants and namespaces
in between.
"""

import re

from kc_connector.core import model

CLUSTER = "cluster"
TENANT = "tenant"
NAMESPACE = "namespace"
TOPIC = "topic"

TOPIC_CONFIG_ASPECT = "topic-config"
BUSINESS_TAGS_ASPECT = "business-tags"

MAPPING = model.CategoryMapping(
    name="streaming",
    levels=(
        model.Level(
            CLUSTER,
            "streaming-cluster",
            "cluster",
            aspects=(BUSINESS_TAGS_ASPECT,),
            resource_segment="clusters",
        ),
        model.Level(
            TENANT,
            "streaming-tenant",
            "tenants",
            aspects=(BUSINESS_TAGS_ASPECT,),
        ),
        model.Level(
            NAMESPACE,
            "streaming-namespace",
            "namespaces",
            aspects=(BUSINESS_TAGS_ASPECT,),
        ),
        model.Level(
            TOPIC,
            "streaming-topic",
            "topics",
            allowed_parents=(CLUSTER, NAMESPACE),
            aspects=(TOPIC_CONFIG_ASPECT, BUSINESS_TAGS_ASPECT),
        ),
    ),
    key_pattern=re.compile(r"[a-z0-9][a-z0-9_-]{0,62}"),
    properties_aspect="source-metadata",
    schema_aspect="schema",
    extra_aspects=(
        TOPIC_CONFIG_ASPECT,
        BUSINESS_TAGS_ASPECT,
    ),
    resource_with_project=True,
)
