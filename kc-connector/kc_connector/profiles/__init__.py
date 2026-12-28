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

"""The source profiles, and what the profiles of several sources share.

Each source has one profile module. A recipe's `source.type` selects the
profile. To add a source, write its profile module and add it to `_PROFILES`.

A module that is not in `_PROFILES`, such as `sampled_schema`, holds what the
profiles of several sources share.
"""

from collections.abc import Mapping

from kc_connector.core import model
from kc_connector.profiles import abs as abs_profile
from kc_connector.profiles import aerospike
from kc_connector.profiles import azure_data_factory
from kc_connector.profiles import cassandra
from kc_connector.profiles import cockroachdb
from kc_connector.profiles import cube
from kc_connector.profiles import db2
from kc_connector.profiles import delta_lake
from kc_connector.profiles import dlt
from kc_connector.profiles import dynamodb
from kc_connector.profiles import elasticsearch
from kc_connector.profiles import fivetran
from kc_connector.profiles import flink
from kc_connector.profiles import glue
from kc_connector.profiles import grafana
from kc_connector.profiles import hex as hex_profile
from kc_connector.profiles import hive
from kc_connector.profiles import hive_metastore
from kc_connector.profiles import iceberg
from kc_connector.profiles import informatica
from kc_connector.profiles import informix
from kc_connector.profiles import kafka
from kc_connector.profiles import kinesis
from kc_connector.profiles import mariadb
from kc_connector.profiles import metabase
from kc_connector.profiles import mongodb
from kc_connector.profiles import neo4j
from kc_connector.profiles import nifi
from kc_connector.profiles import pulsar
from kc_connector.profiles import redshift
from kc_connector.profiles import s3
from kc_connector.profiles import superset
from kc_connector.profiles import tableau
from kc_connector.profiles import teradata
from kc_connector.profiles import tidb
from kc_connector.profiles import timescaledb
from kc_connector.profiles import vertica

_PROFILES: tuple[model.Profile, ...] = (
    abs_profile.AbsProfile(),
    aerospike.AerospikeProfile(),
    azure_data_factory.AzureDataFactoryProfile(),
    cassandra.CassandraProfile(),
    cockroachdb.CockroachDbProfile(),
    cube.CubeProfile(),
    db2.Db2Profile(),
    delta_lake.DeltaLakeProfile(),
    dlt.DltProfile(),
    dynamodb.DynamoDbProfile(),
    elasticsearch.ElasticsearchProfile(),
    fivetran.FivetranProfile(),
    flink.FlinkProfile(),
    glue.GlueProfile(),
    grafana.GrafanaProfile(),
    hex_profile.HexProfile(),
    hive.HiveProfile(),
    hive_metastore.HiveMetastoreProfile(),
    iceberg.IcebergProfile(),
    informatica.InformaticaProfile(),
    informix.InformixProfile(),
    kafka.KafkaProfile(),
    kinesis.KinesisProfile(),
    mariadb.MariaDbProfile(),
    metabase.MetabaseProfile(),
    mongodb.MongoDbProfile(),
    neo4j.Neo4jProfile(),
    nifi.NifiProfile(),
    pulsar.PulsarProfile(),
    redshift.RedshiftProfile(),
    s3.S3Profile(),
    superset.SupersetProfile(),
    tableau.TableauProfile(),
    teradata.TeradataProfile(),
    tidb.TidbProfile(),
    timescaledb.TimescaleDbProfile(),
    vertica.VerticaProfile(),
)


def by_source_type() -> Mapping[str, model.Profile]:
  """Returns the profiles by the recipe `source.type` that selects them."""
  return {profile.source_type: profile for profile in _PROFILES}
