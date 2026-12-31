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

"""Tests of keeping recipe values out of DataHub's text."""

import unittest

from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.profiles import mongodb
from tests import fake_source

_PROFILE = fake_source.StreamProfile()


class _PrintableProfile(fake_source.StreamProfile):
  """The made-up source, with a setting that may be printed but is not read."""

  printable_settings = ("zone",)


class _SiteUrlProfile(fake_source.StreamProfile):
  """Fake profile with a top-level URL setting in recipe_settings."""

  source_type = "site"
  key_setting = "site_name"
  recipe_settings = ("site_name", "site_url")


class _NestedUrlProfile(fake_source.StreamProfile):
  """Fake profile with a nested dotted URL setting in recipe_settings."""

  source_type = "nested"
  recipe_settings = ("platform_instance", "connection.rest_api_url")


class _MultiHostUrlProfile(fake_source.StreamProfile):
  """Fake profile with multi-host and web URL settings in recipe_settings."""

  source_type = "multihost"
  recipe_settings = ("platform_instance", "service_url", "web_service_url")


def _secrets(**config):
  recipe = {"source": {"type": "stream", "config": config}}
  return redaction.secret_texts(recipe, _PROFILE)


class SecretTextsTest(unittest.TestCase):

  def test_settings_that_the_profile_names_are_not_secret(self):
    # The key setting, a setting the profile reads, and a setting of a rule.
    self.assertEqual(
        _secrets(
            platform_instance="cluster-1", region="europe", read_messages=False
        ),
        [],
    )

  def test_printable_setting_is_not_secret_and_not_handed_to_the_profile(self):
    profile = _PrintableProfile()
    config = {
        "platform_instance": "cluster-1",
        "region": "europe",
        "read_messages": False,
        "zone": "zone-b",
    }
    recipe = {"source": {"type": "stream", "config": config}}

    # Without the profile's word, the value is replaced like any other.
    self.assertEqual(redaction.secret_texts(recipe, _PROFILE), ["zone-b"])
    self.assertEqual(redaction.secret_texts(recipe, profile), [])
    self.assertEqual(
        recipe_lib.check(recipe, {"stream": profile}).settings,
        {"platform_instance": "cluster-1", "region": "europe"},
    )

  def test_every_other_string_is_secret_also_in_lists_and_blocks(self):
    self.assertEqual(
        _secrets(
            bootstrap="broker.example:9092",
            options={"password": "hunter22", "retries": 3, "tls": True},
            topics=["orders-.*", {"deny": "internal"}],
        ),
        ["broker.example:9092", "orders-.*", "hunter22", "internal"],
    )

  def test_short_values_are_not_replaced(self):
    self.assertEqual(_secrets(a="", b="x", c="abc", d="abcd"), ["abcd"])

  def test_url_gives_its_user_information_and_its_password_too(self):
    self.assertEqual(
        _secrets(uri="mongodb://reader:p%40ssword@db.example:27017/admin"),
        [
            "mongodb://reader:p%40ssword@db.example:27017/admin",
            "reader:p%40ssword",
            "db.example:27017",
            "db.example",
            "p%40ssword",
            "p@ssword",
            "27017",
        ],
    )

  def test_url_whose_password_has_an_unescaped_slash(self):
    secrets = _secrets(uri="mongodb://reader:pass/word@db.example:27017")
    self.assertIn("pass/word", secrets)
    self.assertIn("db.example:27017", secrets)
    self.assertIn("db.example", secrets)
    self.assertIn("27017", secrets)

  def test_url_without_user_information_redacts_host_and_port(self):
    self.assertEqual(
        _secrets(uri="mongodb://db.example:27017"),
        [
            "mongodb://db.example:27017",
            "db.example:27017",
            "db.example",
            "27017",
        ],
    )

  def test_non_printable_url_redacts_split_host_and_port_in_tracebacks(self):
    cases = (
        (
            "neo4j_tls",
            "neo4j+s://neo4j.internal.example:7687",
            "Failed to DNS resolve address neo4j.internal.example:7687"
            " (host neo4j.internal.example, port 7687)",
            "Failed to DNS resolve address *** (host ***, port ***)",
        ),
        (
            "neo4j_ipv6",
            "neo4j+s://[2001:db8::1]:7687",
            "dial [2001:db8::1]:7687 failed on 2001:db8::1 port 7687",
            "dial *** failed on *** port ***",
        ),
        (
            "neo4j_ipv6_no_port",
            "neo4j+s://[2001:db8::1]",
            "dial [2001:db8::1] failed on 2001:db8::1",
            "dial *** failed on ***",
        ),
        (
            "jdbc_semicolon_authority",
            "jdbc:sqlserver://db.internal.example:1433;user=sa;Pwd=secret12",
            "cannot reach db.internal.example on port 1433",
            "cannot reach *** on port ***",
        ),
        (
            "short_port_skipped",
            "https://db.internal.example:443/api",
            "db.internal.example returned 443 items",
            "*** returned 443 items",
        ),
        (
            "multi_host_with_creds",
            "mongodb://reader:p%40ss@h1.example:27017,h2.example:27018/admin",
            "h1.example:27017 and h2.example (27018) rejected p@ss",
            "*** and *** (***) rejected ***",
        ),
        (
            "multi_host_per_host_creds",
            "pulsar+ssl://u1:p1pass@b1.example:6651,u2:p2pass@b2.example:6652",
            "b1.example:6651 and b2.example (6652) failed",
            "*** and *** (***) failed",
        ),
        (
            "numeric_before_slash_in_password",
            "neo4j+s://user:1234/word@neo4j.internal.example:7687",
            "DNS neo4j.internal.example:7687 user failed 1234 times",
            "DNS *** user failed 1234 times",
        ),
        (
            "colon_numeric_before_slash_in_password",
            "neo4j+s://user:a:1234/word@neo4j.internal.example:7687",
            "DNS neo4j.internal.example:7687 port 7687",
            "DNS *** port ***",
        ),
        (
            "token_with_slash",
            "neo4j+s://tok/en@neo4j.internal.example:7687",
            "DNS neo4j.internal.example:7687 port 7687",
            "DNS *** port ***",
        ),
        (
            "comma_in_password_no_false_positive",
            "neo4j+s://admin:1234,ss@neo4j.internal.example:7687",
            "DNS neo4j.internal.example:7687 admin saw 1234 rows",
            "DNS *** admin saw 1234 rows",
        ),
        (
            "comma_in_username_no_false_positive",
            "neo4j+s://user,name:secret12@neo4j.internal.example:7687",
            "DNS neo4j.internal.example:7687 user failed",
            "DNS *** user failed",
        ),
        (
            "comma_in_token_no_false_positive",
            "neo4j+s://token,part@neo4j.internal.example:7687",
            "DNS neo4j.internal.example:7687 invalid token",
            "DNS *** invalid token",
        ),
        (
            "path_email_still_redacts_host",
            "https://api.internal.example/users/alice@corp.example",
            "GET api.internal.example failed",
            "GET *** failed",
        ),
        (
            "at_and_slash_in_password",
            "neo4j+s://user:p@ss/word@neo4j.internal.example:7687",
            "DNS neo4j.internal.example:7687 (host neo4j.internal.example, port"
            " 7687)",
            "DNS *** (host ***, port ***)",
        ),
        (
            "creds_and_path_email_does_not_overredact_path",
            "https://user:pass@api.internal.example/users/alice@corp.example",
            "GET api.internal.example for corp.example failed",
            "GET *** for corp.example failed",
        ),
    )
    for name, uri, raw_text, expected_text in cases:
      with self.subTest(case=name):
        secrets = _secrets(uri=uri)
        self.assertEqual(redaction.redact(raw_text, secrets), expected_text)

  def test_user_info_setting_gives_its_password_too(self):
    self.assertEqual(
        _secrets(
            schema_registry_config={
                "basic.auth.user.info": "sr_user:p%40ss:word"
            }
        ),
        ["sr_user:p%40ss:word", "p%40ss:word", "p@ss:word"],
    )

  def test_user_info_setting_respects_min_chars_and_skips_non_colon_values(
      self,
  ):
    self.assertEqual(
        _secrets(
            options={
                "basic.auth.user.info": "sr_user:abc",
                "other_user_info": "no-colon-here",
            }
        ),
        ["no-colon-here", "sr_user:abc"],
    )

  def test_host_port_setting_redacts_split_host_and_port(self):
    cases = (
        (
            "ipv4",
            "127.0.0.1:5432",
            ["127.0.0.1:5432", "127.0.0.1", "5432"],
            'connect to server at "127.0.0.1", port 5432 failed',
            'connect to server at "***", port *** failed',
        ),
        (
            "hostname",
            "db2.internal.example:50001",
            ["db2.internal.example:50001", "db2.internal.example", "50001"],
            "Cannot connect to db2.internal.example on port 50001",
            "Cannot connect to *** on port ***",
        ),
        (
            "ipv6",
            "[2001:db8::1]:26257",
            ["[2001:db8::1]:26257", "2001:db8::1", "26257"],
            "dial tcp 2001:db8::1 port 26257 refused",
            "dial tcp *** port *** refused",
        ),
        (
            "short_port_skipped",
            "db.internal:80",
            ["db.internal:80", "db.internal"],
            "host db.internal returned 80 rows",
            "host *** returned 80 rows",
        ),
        (
            "comma_separated",
            "node1.internal:9088,node2.internal:9089",
            [
                "node1.internal:9088,node2.internal:9089",
                "node1.internal",
                "node2.internal",
                "9088",
                "9089",
            ],
            "failed on node1.internal (9088) and node2.internal (9089)",
            "failed on *** (***) and *** (***)",
        ),
    )
    for name, host_port, expected_secrets, raw_text, expected_text in cases:
      with self.subTest(case=name):
        secrets = _secrets(host_port=host_port)
        self.assertEqual(secrets, expected_secrets)
        self.assertEqual(redaction.redact(raw_text, secrets), expected_text)

  def test_all_recipe_secrets_splits_host_port(self):
    recipe = {
        "source": {
            "type": "timescaledb",
            "config": {"host_port": "tsdb.internal:5432"},
        }
    }
    secrets = redaction.all_recipe_secrets(recipe)
    for expected in ("tsdb.internal:5432", "tsdb.internal", "5432"):
      self.assertIn(expected, secrets)

  def test_host_port_in_recipe_settings_is_still_redacted(self):
    class _HostPortProfile(fake_source.StreamProfile):
      recipe_settings = ("region", "host_port")

    recipe = {
        "source": {
            "type": "stream",
            "config": {
                "cluster": "c1",
                "region": "us-east-2",
                "host_port": "wg.123456789012.us-east-2.redshift-serverless.amazonaws.com:5439",
            },
        }
    }
    secrets = redaction.secret_texts(recipe, _HostPortProfile())
    self.assertNotIn("us-east-2", secrets)
    self.assertIn(
        "wg.123456789012.us-east-2.redshift-serverless.amazonaws.com:5439",
        secrets,
    )
    self.assertIn(
        "wg.123456789012.us-east-2.redshift-serverless.amazonaws.com", secrets
    )
    self.assertIn("5439", secrets)

  def test_semicolon_jdbc_props_extract_individual_sensitive_values(self):
    props = (
        "SSLCONNECTION=true;"
        "DB_LOCALE=en_US.utf8;"
        "SSL_TRUSTSTORE=/etc/ssl/informix-truststore.jks;"
        "SSL_TRUSTSTORE_PASSWORD=p%40ssword-secret;"
        "KEYSTORE_PASS=abc"
    )
    secrets = _secrets(extra_props=props)

    for expected in (
        props,
        "/etc/ssl/informix-truststore.jks",
        "p%40ssword-secret",
        "p@ssword-secret",
    ):
      self.assertIn(expected, secrets)
    for benign in ("true", "en_US.utf8", "abc"):
      self.assertNotIn(benign, secrets)

  def test_single_sensitive_jdbc_prop_extracts_value_and_redacts_error(self):
    secrets = _secrets(extra_props="SSL_TRUSTSTORE_PASSWORD=truststore-secret")

    self.assertIn("truststore-secret", secrets)
    self.assertEqual(
        redaction.redact(
            "Keystore password was incorrect: truststore-secret", secrets
        ),
        "Keystore password was incorrect: ***",
    )

  def test_printable_profile_url_settings_redact_only_embedded_credentials(
      self,
  ):
    cases = (
        (
            "site_url",
            _SiteUrlProfile(),
            {
                "site_name": "site-prod",
                "site_url": (
                    "https://admin:secret123@site.example.com:8443/app"
                ),
            },
            ["admin:secret123", "secret123"],
            "GET https://admin:secret123@site.example.com:8443/app failed",
            "GET https://***@site.example.com:8443/app failed",
        ),
        (
            "nested_rest_api_url",
            _NestedUrlProfile(),
            {
                "platform_instance": "nested-prod",
                "connection": {
                    "rest_api_url": (
                        "https://api_user:s3cr3tpass@api.example.com:8081"
                    ),
                },
            },
            ["api_user:s3cr3tpass", "s3cr3tpass"],
            "connect https://api_user:s3cr3tpass@api.example.com:8081",
            "connect https://***@api.example.com:8081",
        ),
        (
            "service_and_web_urls",
            _MultiHostUrlProfile(),
            {
                "platform_instance": "cluster-prod",
                "service_url": (
                    "pulsar+ssl://broker_user:brokerPass1@broker.example:6651"
                ),
                "web_service_url": (
                    "https://web_user:webPass2@broker.example:8443/admin"
                ),
            },
            [
                "broker_user:brokerPass1",
                "web_user:webPass2",
                "brokerPass1",
                "webPass2",
            ],
            (
                "pulsar+ssl://broker_user:brokerPass1@broker.example:6651 and"
                " https://web_user:webPass2@broker.example:8443/admin"
            ),
            (
                "pulsar+ssl://***@broker.example:6651 and"
                " https://***@broker.example:8443/admin"
            ),
        ),
    )
    for (
        name,
        profile,
        config,
        expected_secrets,
        raw_text,
        expected_text,
    ) in cases:
      with self.subTest(case=name):
        recipe = {"source": {"type": profile.source_type, "config": config}}
        secrets = redaction.secret_texts(recipe, profile)
        self.assertEqual(secrets, expected_secrets)
        self.assertEqual(redaction.redact(raw_text, secrets), expected_text)

  def test_printable_url_redacts_percent_encoded_and_decoded_password(self):
    profile = _SiteUrlProfile()
    recipe = {
        "source": {
            "type": profile.source_type,
            "config": {
                "site_name": "site-prod",
                "site_url": (
                    "https://admin:p%40ss%2Fword@site.example.com:8443/app"
                ),
            },
        }
    }

    secrets = redaction.secret_texts(recipe, profile)

    self.assertEqual(
        secrets, ["admin:p%40ss%2Fword", "p%40ss%2Fword", "p@ss/word"]
    )
    self.assertEqual(
        redaction.redact(
            "url=https://admin:p%40ss%2Fword@site.example.com:8443/app"
            " decoded=p@ss/word",
            secrets,
        ),
        "url=https://***@site.example.com:8443/app decoded=***",
    )

  def test_printable_url_without_credentials_is_not_redacted(self):
    profile = _SiteUrlProfile()
    recipe = {
        "source": {
            "type": profile.source_type,
            "config": {
                "site_name": "site-prod",
                "site_url": "https://site.example.com:8443/app",
            },
        }
    }

    self.assertEqual(redaction.secret_texts(recipe, profile), [])

  def test_printable_url_with_at_in_path_query_or_fragment_is_not_redacted(
      self,
  ):
    profile = _SiteUrlProfile()
    urls = (
        "https://site.example.com:8443/users/alice@example.com",
        "https://site.example.com/api?email=alice@example.com",
        "https://site.example.com?email=alice@example.com",
        "https://site.example.com#section@1",
        "https://[2001:db8::1]:8443/users/alice@example.com",
        "see https://site.example.com or email alice@example.com",
    )
    for url in urls:
      with self.subTest(url=url):
        recipe = {
            "source": {
                "type": profile.source_type,
                "config": {"site_name": "site-prod", "site_url": url},
            }
        }
        self.assertEqual(redaction.secret_texts(recipe, profile), [])

  def test_printable_url_with_userinfo_and_at_in_path_redacts_only_userinfo(
      self,
  ):
    profile = _SiteUrlProfile()
    cases = (
        (
            "https://admin:secret123@site.example.com:8443/users/alice@example.com",
            "https://***@site.example.com:8443/users/alice@example.com",
        ),
        (
            "https://admin:secret123@site.example.com?email=alice@example.com",
            "https://***@site.example.com?email=alice@example.com",
        ),
        (
            "https://admin:secret123@site.example.com#alice@example.com",
            "https://***@site.example.com#alice@example.com",
        ),
    )
    for url, expected in cases:
      with self.subTest(url=url):
        recipe = {
            "source": {
                "type": profile.source_type,
                "config": {"site_name": "site-prod", "site_url": url},
            }
        }
        secrets = redaction.secret_texts(recipe, profile)
        self.assertEqual(secrets, ["admin:secret123", "secret123"])
        self.assertEqual(redaction.redact(url, secrets), expected)

  def test_printable_url_token_only_and_empty_userinfo(self):
    profile = _SiteUrlProfile()
    cases = (
        (
            "https://secret_token@site.example.com:8443/app",
            ["secret_token"],
        ),
        (
            "https://tok%2Fsecret@site.example.com:8443/app",
            ["tok%2Fsecret", "tok/secret"],
        ),
        (
            "https://@site.example.com:8443/app",
            [],
        ),
    )
    for url, expected_secrets in cases:
      with self.subTest(url=url):
        recipe = {
            "source": {
                "type": profile.source_type,
                "config": {"site_name": "site-prod", "site_url": url},
            }
        }
        self.assertEqual(
            redaction.secret_texts(recipe, profile), expected_secrets
        )

  def test_printable_url_with_unescaped_at_or_comma_in_password(self):
    profile = _SiteUrlProfile()
    cases = (
        (
            "https://admin:p@ssword@site.example.com:8443/app",
            ["admin:p@ssword", "p@ssword"],
            "https://***@site.example.com:8443/app",
        ),
        (
            "https://admin:pa,ssword@site.example.com:8443/app",
            ["admin:pa,ssword", "pa,ssword"],
            "https://***@site.example.com:8443/app",
        ),
    )
    for url, expected_secrets, expected_redacted in cases:
      with self.subTest(url=url):
        recipe = {
            "source": {
                "type": profile.source_type,
                "config": {"site_name": "site-prod", "site_url": url},
            }
        }
        secrets = redaction.secret_texts(recipe, profile)
        self.assertEqual(secrets, expected_secrets)
        self.assertEqual(redaction.redact(url, secrets), expected_redacted)

  def test_printable_multi_host_service_url_redacts_all_credentials(
      self,
  ):
    profile = _MultiHostUrlProfile()
    cases = (
        (
            "first_host_creds",
            "pulsar+ssl://user:secret123@broker1.example:6651,broker2.example:6651",
            ["user:secret123", "secret123"],
            "pulsar+ssl://***@broker1.example:6651,broker2.example:6651",
        ),
        (
            "second_host_creds",
            "pulsar+ssl://broker1.example:6651,user:secret123@broker2.example:6651",
            ["user:secret123", "secret123"],
            "pulsar+ssl://broker1.example:6651,***@broker2.example:6651",
        ),
        (
            "both_hosts_creds",
            "pulsar+ssl://user1:pass1@broker1.example:6651,user2:pass2@broker2.example:6651",
            ["user1:pass1", "user2:pass2", "pass1", "pass2"],
            "pulsar+ssl://***@broker1.example:6651,***@broker2.example:6651",
        ),
        (
            "multi_scheme_second_creds",
            "pulsar+ssl://broker1.example:6651,pulsar+ssl://user:secret123@broker2.example:6651",
            ["user:secret123", "secret123"],
            "pulsar+ssl://broker1.example:6651,pulsar+ssl://***@broker2.example:6651",
        ),
    )
    for name, service_url, expected_secrets, expected_redacted in cases:
      with self.subTest(case=name):
        recipe = {
            "source": {
                "type": profile.source_type,
                "config": {
                    "platform_instance": "cluster-prod",
                    "service_url": service_url,
                },
            }
        }
        secrets = redaction.secret_texts(recipe, profile)
        self.assertEqual(secrets, expected_secrets)
        self.assertEqual(
            redaction.redact(service_url, secrets), expected_redacted
        )

  def test_printable_ipv6_url_with_credentials_redacts_only_credentials(self):
    profile = _SiteUrlProfile()
    url = "https://admin:secret123@[2001:db8::1]:8443/app"
    recipe = {
        "source": {
            "type": profile.source_type,
            "config": {"site_name": "site-prod", "site_url": url},
        }
    }

    secrets = redaction.secret_texts(recipe, profile)

    self.assertEqual(secrets, ["admin:secret123", "secret123"])
    self.assertEqual(
        redaction.redact(url, secrets),
        "https://***@[2001:db8::1]:8443/app",
    )

  def test_printable_setting_nested_containers_extract_only_url_credentials(
      self,
  ):
    profile = _PrintableProfile()
    recipe = {
        "source": {
            "type": "stream",
            "config": {
                "platform_instance": "cluster-1",
                "region": "europe",
                "zone": [
                    "https://list_user:listPass1@host1.example:8443/path",
                    ("https://tuple_user:tuplePass2@host2.example:8443",),
                    {
                        "primary": (
                            "https://map_user:mapPass3@host3.example:8443/api"
                        ),
                        "label": "plain-printable-label",
                    },
                ],
            },
        }
    }

    secrets = redaction.secret_texts(recipe, profile)

    self.assertEqual(
        secrets,
        [
            "tuple_user:tuplePass2",
            "list_user:listPass1",
            "map_user:mapPass3",
            "tuplePass2",
            "listPass1",
            "mapPass3",
        ],
    )
    self.assertNotIn("plain-printable-label", secrets)

  def test_printable_url_respects_min_chars_for_credentials(self):
    profile = _SiteUrlProfile()
    recipe = {
        "source": {
            "type": profile.source_type,
            "config": {
                "site_name": "site-prod",
                "site_url": "https://admin:ab@site.example.com:8443/app",
            },
        }
    }

    self.assertEqual(redaction.secret_texts(recipe, profile), ["admin:ab"])


class RedactTest(unittest.TestCase):

  def test_replaces_every_occurrence_longest_first(self):
    secrets = ["reader:hunter22", "hunter22"]

    self.assertEqual(
        redaction.redact(
            "auth failed for reader:hunter22 (password hunter22)", secrets
        ),
        "auth failed for *** (password ***)",
    )

  def test_text_without_a_secret_is_unchanged(self):
    self.assertEqual(redaction.redact("no answer", ["hunter22"]), "no answer")


class AllRecipeSecretsTest(unittest.TestCase):

  def test_collects_strings_urls_and_user_info_without_a_profile(self):
    recipe = {
        "source": {
            "type": "custom",
            "config": {
                "uri": "mongodb://reader:p%40ssword@db.example:27017/admin",
                "basic.auth.user.info": "sr_user:sr-secret",
                "short": "abc",
                "nested": ("tuple-secret", {"token": "nested-secret"}),
            },
        },
        "extra": "top-level-secret",
    }

    secrets = redaction.all_recipe_secrets(recipe)

    for expected in (
        "mongodb://reader:p%40ssword@db.example:27017/admin",
        "reader:p%40ssword",
        "p%40ssword",
        "p@ssword",
        "sr_user:sr-secret",
        "sr-secret",
        "tuple-secret",
        "nested-secret",
        "top-level-secret",
    ):
      self.assertIn(expected, secrets)
    self.assertNotIn("abc", secrets)
    # Longest first.
    self.assertEqual(
        list(secrets), sorted(secrets, key=lambda text: (-len(text), text))
    )

  def test_empty_recipe_returns_no_secrets(self):
    self.assertEqual(redaction.all_recipe_secrets({}), [])


class RedactBearerTokensTest(unittest.TestCase):

  def test_masks_bearer_tokens_preserving_delimiters_and_case(self):
    cases = (
        (
            "Authorization: Bearer secret-oauth-token",
            "Authorization: Bearer ***",
        ),
        (
            "{'Authorization': 'Bearer eyJ0eXAi.eyJzdWI.sig=='}",
            "{'Authorization': 'Bearer ***'}",
        ),
        (
            '{"Authorization": "bearer tok_123-abc"}',
            '{"Authorization": "bearer ***"}',
        ),
        (
            "Bearer token-one\nnext line stays intact",
            "Bearer ***\nnext line stays intact",
        ),
    )
    for raw, expected in cases:
      with self.subTest(raw=raw):
        self.assertEqual(redaction.redact_bearer_tokens(raw), expected)

  def test_masks_google_oauth_ya29_tokens(self):
    # Assemble synthetic OAuth tokens at runtime so secret scanners do not flag
    # these unit test fixtures as leaked credentials.
    oauth_prefix = "ya29" + "."
    long_tok = f"{oauth_prefix}a0AfH6SMBxyz_123-abc/def+ghi=="
    short_tok = f"{oauth_prefix}short_tok"
    text = f"failed with token '{long_tok}' and access_token={short_tok}&foo=bar"
    self.assertEqual(
        redaction.redact_bearer_tokens(text),
        "failed with token '***' and access_token=***&foo=bar",
    )

  def test_bearer_without_token_on_same_line_is_unchanged(self):
    text = "missing Bearer\nnext_token"
    self.assertEqual(redaction.redact_bearer_tokens(text), text)

  def test_masks_basic_auth_headers_without_mangling_prose(self):
    # Base64 of "reader:hunter22" (padded) and "reader:hunter2" (unpadded).
    basic_creds = "cmVhZGVyOmh1bnRlcjIy"
    unpadded_creds = "cmVhZGVyOmh1bnRlcjI"
    cases = (
        (
            f"Authorization: Basic {basic_creds}",
            "Authorization: Basic ***",
        ),
        (
            f"headers={{'Authorization': 'Basic {basic_creds}'}}",
            "headers={'Authorization': 'Basic ***'}",
        ),
        (
            f"rejected Basic {basic_creds} on retry",
            "rejected Basic *** on retry",
        ),
        (
            f"rejected Basic {unpadded_creds} without padding",
            "rejected Basic *** without padding",
        ),
        (
            "Basic authentication failed for user",
            "Basic authentication failed for user",
        ),
    )
    for raw, expected in cases:
      with self.subTest(raw=raw):
        self.assertEqual(redaction.redact_bearer_tokens(raw), expected)

  def test_auth_header_basic_regex_handles_long_whitespace_linearly(self):
    # Regression guard against quadratic backtracking on long whitespace runs.
    text = "Authorization" + (" " * 20000) + "X"
    self.assertEqual(redaction.redact_bearer_tokens(text), text)


class JdbcUrlAndMultilineSecretTest(unittest.TestCase):

  def test_jdbc_url_and_url_query_param_secrets_are_redacted(self):
    recipe = {
        "source": {
            "type": "site",
            "config": {
                "site_name": "prod",
                "jdbc_url": (
                    "jdbc:sqlserver://db.example:1433;user=sa;"
                    "Pwd=jdbc-secret-pw;trustStorePassword=ts-secret"
                ),
                "hive_url": (
                    "jdbc:hive2://db.example:10000/default;"
                    "password=hive-pw?token=hive-tok-1"
                ),
                "kv_with_url": (
                    "password=first-prop-pw;endpoint=https://db.example"
                ),
                "bracket_url": (
                    "mongodb://user:p[ssword@db.example:27017/"
                    "?api-key=brk-key-99"
                ),
                "site_url": (
                    "https://api.example/v1?token=YWJj+ZGVm=&"
                    "password=url%2Bpass/77&authSource=admin"
                ),
            },
        }
    }

    secrets = redaction.secret_texts(recipe, _SiteUrlProfile())
    redacted = redaction.redact(
        "failed jdbc-secret-pw ts-secret hive-pw hive-tok-1 first-prop-pw "
        "brk-key-99 YWJj+ZGVm= url%2Bpass/77 url+pass/77 admin",
        secrets,
    )

    self.assertEqual(
        redacted, "failed *** *** *** *** *** *** *** *** *** admin"
    )

  def test_mongodb_template_uuid_representation_is_not_treated_as_secret(self):
    recipe = {
        "source": {
            "type": "mongodb",
            "config": {
                "platform_instance": "shop-prod",
                "connect_uri": "mongodb://reader:hunter22@db.example:27017",
                "options": {"uuidRepresentation": "standard"},
            },
        }
    }

    secrets = redaction.secret_texts(recipe, mongodb.MongoDbProfile())

    self.assertNotIn("standard", secrets)
    self.assertIn("hunter22", secrets)

  def test_multiline_secret_redacts_escaped_traceback_and_individual_lines(
      self,
  ):
    secret_blob = (
        "multiline-secret-header-line\n"
        "secret-key-body-material-12345678\n"
        "multiline-secret-footer-line"
    )

    secrets = _secrets(platform_instance="prod", private_key=secret_blob)
    escaped_trace = f"ValueError: key={secret_blob!r}"
    line_leak = "invalid key secret-key-body-material-12345678"

    self.assertNotIn(
        "secret-key-body-material-12345678",
        redaction.redact(escaped_trace, secrets),
    )
    self.assertEqual(redaction.redact(line_leak, secrets), "invalid key ***")

  def test_host_setting_splits_comma_separated_host_ports(self):
    secrets = _secrets(
        platform_instance="search-prod",
        host="es1.internal:9200,es2.internal:9201",
    )
    trace = (
        "HTTPSConnectionPool(host='es1.internal', port=9200): "
        "fallback es2.internal:9201 failed"
    )
    redacted = redaction.redact(trace, secrets)
    self.assertNotIn("es1.internal", redacted)
    self.assertNotIn("es2.internal", redacted)
    self.assertNotIn("9200", redacted)
    self.assertNotIn("9201", redacted)

    portless = _secrets(
        platform_instance="search-prod",
        host="es1.internal,es2.internal",
    )
    redacted_portless = redaction.redact(
        "failed connecting to es1.internal and es2.internal", portless
    )
    self.assertNotIn("es1.internal", redacted_portless)
    self.assertNotIn("es2.internal", redacted_portless)

  def test_redact_bearer_tokens_masks_elasticsearch_api_key_headers(self):
    b64_key = "a2V5X2lkOnNlY3JldF9hcGlfa2V5"
    header = f"Authorization: ApiKey {b64_key}"
    standalone = f"failed with ApiKey {b64_key} in transport"
    self.assertEqual(
        redaction.redact_bearer_tokens(header), "Authorization: ApiKey ***"
    )
    self.assertEqual(
        redaction.redact_bearer_tokens(standalone),
        "failed with ApiKey *** in transport",
    )


class RedactTracebackTest(unittest.TestCase):

  def test_masks_recipe_secrets_and_oauth_tokens(self):
    fake_oauth_token = "ya29" + ".a0AfH6SM12345"
    trace = (
        "Traceback (most recent call last):\n"
        '  File "app.py", line 10, in run\n'
        "    connect('mongodb://reader:hunter22@db.example:27017')\n"
        "RuntimeError: auth failed with Bearer secret-oauth-token"
        f" and {fake_oauth_token} for hunter22\n"
    )
    secrets = ["mongodb://reader:hunter22@db.example:27017", "hunter22"]

    redacted = redaction.redact_traceback(trace, secrets)

    for leaked in (
        "mongodb://reader:hunter22@db.example:27017",
        "hunter22",
        "secret-oauth-token",
        fake_oauth_token,
    ):
      self.assertNotIn(leaked, redacted)
    self.assertIn("Bearer ***", redacted)
    self.assertIn("and *** for ***", redacted)

  def test_masks_full_ya29_token_when_recipe_secret_is_a_substring(self):
    oauth_prefix = "ya29" + "."
    trace = (
        f"RuntimeError: tok1={oauth_prefix}prod_tail_secret123"
        f" tok2={oauth_prefix}head_prod_tail_secret456\n"
    )

    redacted = redaction.redact_traceback(trace, ["prod"])

    self.assertNotIn("tail_secret123", redacted)
    self.assertNotIn("tail_secret456", redacted)
    self.assertEqual(redacted, "RuntimeError: tok1=*** tok2=***\n")


if __name__ == "__main__":
  unittest.main()
