# Contribute to the Knowledge Catalog connector

This page is for developers who change the connector or add a source. To use the
connector, see the [README](README.md).

## Repository layout

| Path | What it holds |
| :-- | :-- |
| `pyproject.toml` | The package: the pinned DataHub version, one extra per source, and the `kc-connector` command |
| `uv.lock` | Cross-platform locked transitive dependencies and hashes used by automated SCA scanning (OSV-Scanner) and Dependabot |
| `kc_connector/core/` | What is the same for every source: the command line, the recipe checks, the DataHub run, the checks on DataHub's report and output, the import items and Knowledge Catalog's limits, the checks on the target entry group, the import file, the upload, and the import job |
| `kc_connector/core/model.py` | The interface between the core and a profile |
| `kc_connector/categories/` | What the sources of one category share: the entry types, the names of the aspect types, and the entry ID pattern |
| `kc_connector/profiles/` | One module per source, and modules with what the profiles of several sources share, such as `sampled_schema.py` |
| `kc_connector/recipes/` | One recipe template per source; installed with the package |
| `docs/` | One page per source: how to run the connector for it and how its objects appear in Knowledge Catalog |
| `tests/core/` | Unit tests for the core, packaging, README invariants, and repo-wide recipe security default guardrails |
| `tests/profiles/` | One test module per source (`SOURCE_NAME_test.py`) covering the profile, its recipe template, and end-to-end golden checks |
| `tests/testdata/` | Recorded DataHub output and the expected import file for each source |

## Profiles and the core

A profile describes; the core decides. A profile turns DataHub's entities into
source-neutral objects and reports what it cannot map. It gets only the recipe
settings that it names, and the core checks that it accounted for every DataHub
entity. A profile cannot switch off a check.

What a profile describes belongs to the source system. No entry holds a DataHub
identifier, and no property or annotation has a name that is DataHub's. The one
exception is the type of a field, which is written as DataHub reports it.

`kc_connector/core/datahub_runner.py` is the only module that imports DataHub.

In messages, help text, recipe templates, and the user documentation, call
DataHub "the extractor". Name DataHub only in the README's section
[Extractor](README.md#extractor) and in one paragraph of a source's page.

## Add a source

`SOURCE_NAME` is the `source.type` of the source's recipe.

1.  Record real DataHub output of the source: run DataHub with a recipe for the
    source and a `file` sink, as `kc_connector/core/datahub_runner.py` does.
    Read the code of DataHub's source: what it emits, what it skips, and where
    it warns and continues. For a source that the connector already supports,
    pass `--keep-extractor-output` to keep a sanitized copy of the same output
    next to the import file, as `NAME.extractor.json`.
1.  Write `kc_connector/profiles/SOURCE_NAME.py` and add it to
    `kc_connector/profiles/__init__.py`. Reuse the category mapping of the
    source's category, or add one in `kc_connector/categories/`. When writing a
    profile:
    *   Keep `recipe_settings` and `printable_settings` minimal: list only
        non-secret settings the profile reads or needs printed (never passwords,
        tokens, API keys, or `user.info`/`user_info` keys).
    *   Route any `externalUrl` through
        `kc_connector.core.urls.sanitize_external_url()`, and never copy raw
        URLs containing credentials into entries.
    *   Route nested schemas through `schema_tree.build()` (which enforces
        `MAX_FIELDS` and `MAX_DEPTH`), avoid unbounded recursive tree walkers,
        bound custom graph or DAG traversals with explicit depth and node-visit
        budgets, and avoid super-linear regexes on untrusted source metadata.
    *   Use `recipe_rules` to forbid DataHub data-profiling or payload-sampling
        options when they read source data values into catalog metadata (unless
        schema sampling is the documented mechanism for a schemaless store).
1.  Add an extra named `SOURCE_NAME` in `pyproject.toml`: DataHub's extra of the
    same name, at the pinned version, and regenerate `uv.lock` with `uv lock`.
1.  Add the recipe template, `kc_connector/recipes/SOURCE_NAME.yaml`, and put
    the recorded output and the expected import file under
    `tests/testdata/SOURCE_NAME/`. Every recipe template must keep TLS and
    authenticated mode active by default using `${ENV_VAR}` placeholders (never
    commented-out TLS settings, and never active `http://`, `pulsar://`,
    `neo4j://`, `bolt://`, `neo4j+ssc://`, or `bolt+ssc://` URLs,
    `SASL_PLAINTEXT`, `PLAINTEXT`, `NO_AUTH`, `sslmode` of `disable`/`allow`/
    `prefer`, `verify_ssl: false`, or `tls_enabled: false`); document any
    local-testing opt-outs in comments only. `tests/core/recipe_security_test.py`
    automatically rejects those active insecure settings across every shipped
    template. Configure credentials as separate `${ENV_VAR}` fields rather than
    embedding `user:pass@` inside URLs.
1.  Test the profile and its recipe template in
    `tests/profiles/SOURCE_NAME_test.py`, and compare the import file with the
    expected golden file under `tests/testdata/SOURCE_NAME/`.
1.  Write the page of the source, `docs/SOURCE_NAME.md`. Use an existing page as
    the model: keep its sections and their order. Refer to the
    [README](README.md) for Application Default Credentials (ADC) Google Cloud
    setup (rather than `gcloud auth login`) and for the catalog IAM vs. source
    ACL visibility boundary, and recommend TLS and least-privilege read-only
    source credentials.
1.  Add the source to the table of sources in the [README](README.md). The
    README names a source only in that table; `tests/core/readme_test.py` checks
    this.
1.  If the profile needs a change in `kc_connector/core/`, treat it as a change
    to the core: it affects every source.

## Change the pinned DataHub version

A new DataHub release can change its output without any error, so the connector
accepts exactly one version. Change the version in `pyproject.toml`, in
`kc_connector/core/datahub_runner.py`, and in the README together, regenerate
`uv.lock` with `uv lock`, and test every source with the new version. The tests
fail if the version differs across `pyproject.toml`, `datahub_runner.py`, and
`README.md`.

## Run the tests

The tests need Python 3.11 or later and PyYAML (`pip install pyyaml`). They need
no DataHub, no source system, and no network access.

Run the tests in this directory:

```bash
python3 -m unittest discover -s tests -p '*_test.py'
```

The run ends with `OK`.

To run the connector from your copy of the code, install it in a virtual
environment from this directory:

```bash
pip install '.[SOURCE_NAME]'
```

## Submit a change

Contributions follow the repository's contribution policy in
[CONTRIBUTING.md](../CONTRIBUTING.md):

1.  Sign the Google Contributor License Agreement (CLA) — individual or
    corporate — as described in [CONTRIBUTING.md](../CONTRIBUTING.md).
1.  Include the standard Apache 2.0 license header (see [LICENSE](LICENSE)) at
    the top of every source and YAML file.
1.  Run the full unit test suite (`python3 -m unittest discover -s tests -p '*_test.py'`)
    and, if dependencies or extras changed, run `uv lock` and verify
    `uv lock --check` succeeds.
1.  Open a pull request against
    [GoogleCloudPlatform/knowledge-catalog](https://github.com/GoogleCloudPlatform/knowledge-catalog).
    Pull requests under `kc-connector/` require review from
    the code owners listed in `.github/CODEOWNERS` and passing CI checks (plus
    OSV-Scanner vulnerability checks when dependencies or `uv.lock` change).
