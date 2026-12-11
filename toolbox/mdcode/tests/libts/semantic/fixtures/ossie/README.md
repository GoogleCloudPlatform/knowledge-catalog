# Vendored Apache Ossie reference examples

`tpcds_semantic_model.yaml` is copied from the Apache Ossie
project and is used here as an interop fixture: it proves the loader ingests a
real, spec-owner-authored OSI document (v0.2.0.dev0).

- Source: https://github.com/apache/ossie/blob/main/examples/tpcds_semantic_model.yaml
- License: Apache License 2.0 (the file retains its original ASF license header).

Its five dataset sources are rewritten as BigQuery resource names, since kcmd
does not accept bare table names.

`osi-schema.json` is the Ossie 0.2.0.dev0 core JSON Schema (Draft 2020-12),
copied unmodified from the same project at commit 6c3173054f2b. Ossie has since
renamed the file to `ossie-schema.json`. `osi_schema.test.ts` validates every
`0.2.0.dev0` fixture against it. A fixture that drifts from the spec fails the
suite, such as one with a dialect outside the 0.2.0.dev0 list. This is the same
JSON-Schema check the Apache validator (`validation/validate.py`) runs as its
first step, done in-process with ajv so it needs no Python/PyPI dependency.

- Source: https://github.com/apache/ossie/blob/6c3173054f2b0556bd7bedbb3f204ee5712f1600/core-spec/osi-schema.json
- License: Apache License 2.0.

`ossie-schema.json` is the Apache Ossie 0.3.0.dev0 core JSON Schema, copied
unmodified from the same project at commit c00b42c2c. `osi_schema.test.ts`
validates every `0.3.0.dev0` fixture against it. When the pinned commit moves,
run Ossie's validator, `validation/validate.py`, on kcmd's vanilla output by
hand. The validator needs Python, which kcmd's tests avoid.

- Source: https://github.com/apache/ossie/blob/c00b42c2c3078631510bf31d03f07f609909fe62/core-spec/ossie-schema.json
- License: Apache License 2.0.

These are test inputs only; they are not part of the shipped package.
