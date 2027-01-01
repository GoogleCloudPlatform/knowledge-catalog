// Behavior spec for the GoogleSQL identifier-quoting helpers
// (src/libts/semantic/sql_identifiers.ts) both graph generators use to keep a
// reserved-keyword name (an entity called `Order`, a field called `end`) from
// becoming a syntax error in the emitted DDL.

import {describe, expect, test} from 'bun:test';

import {decodeGoogleSqlQuotedIdentifier, isReservedKeyword, leadingDmlVerb, quoteColumnIfReserved, quoteIdentifier, quoteIfReserved, referencedParameters, spannerVolatileFunction} from '../../../src/libts/semantic/sql_identifiers';

describe('isReservedKeyword', () => {
  test('recognizes reserved keywords case-insensitively', () => {
    expect(isReservedKeyword('order')).toBe(true);
    expect(isReservedKeyword('ORDER')).toBe(true);
    expect(isReservedKeyword('Order')).toBe(true);
    expect(isReservedKeyword('group')).toBe(true);
    expect(isReservedKeyword('from')).toBe(true);
  });

  test('non-reserved keywords are legal bare identifiers', () => {
    // KEY, VALUE, and SOURCE are keywords but NOT reserved, so they are not
    // quoted -- quoting them would churn existing output for no reason.
    expect(isReservedKeyword('key')).toBe(false);
    expect(isReservedKeyword('value')).toBe(false);
    expect(isReservedKeyword('source')).toBe(false);
    expect(isReservedKeyword('Customer')).toBe(false);
    expect(isReservedKeyword('order_id')).toBe(false);
  });
});

describe('quoteIfReserved', () => {
  test('backticks a simple identifier that is a reserved keyword', () => {
    expect(quoteIfReserved('Order')).toBe('`Order`');
    expect(quoteIfReserved('from')).toBe('`from`');
  });

  test('leaves a non-reserved simple identifier byte-for-byte', () => {
    expect(quoteIfReserved('Customer')).toBe('Customer');
    expect(quoteIfReserved('order_id')).toBe('order_id');
    expect(quoteIfReserved('key')).toBe('key');
  });

  test('passes a non-simple value through unchanged', () => {
    // A computed expression at a KEY/REFERENCES site is a separate error the
    // generators warn about; this helper must not rewrite it.
    expect(quoteIfReserved('a + b')).toBe('a + b');
    expect(quoteIfReserved('`already`')).toBe('`already`');
  });
});

describe('quoteColumnIfReserved', () => {
  test('backticks a lone reserved keyword, which a binding reads as a column', () => {
    expect(quoteColumnIfReserved('order')).toBe('`order`');
    expect(quoteColumnIfReserved('Range')).toBe('`Range`');
  });

  // Backticked, each would be a column of that name.
  test('leaves TRUE, FALSE and NULL bare, in any case, since they are values', () => {
    for (const value of ['TRUE', 'false', 'Null']) {
      expect(quoteColumnIfReserved(value)).toBe(value);
    }
  });

  test('passes anything else through unchanged', () => {
    expect(quoteColumnIfReserved('order_id')).toBe('order_id');
    expect(quoteColumnIfReserved('a + b')).toBe('a + b');
    expect(quoteColumnIfReserved('`order`')).toBe('`order`');
  });
});

describe('quoteIdentifier', () => {
  test(
      'quotes a reserved keyword or a non-simple name; leaves the rest bare',
      () => {
        expect(quoteIdentifier('Order')).toBe('`Order`');
        expect(quoteIdentifier('Customer')).toBe('Customer');
        expect(quoteIdentifier('has-hyphen')).toBe('`has-hyphen`');
      });

  test('escapes an embedded backtick or backslash', () => {
    expect(quoteIdentifier('we`ird')).toBe('`we\\`ird`');
    expect(quoteIdentifier('we\\ird')).toBe('`we\\\\ird`');
  });
});

describe('pins to the authoritative GoogleSQL reserved set (not the transpiler)',
         () => {
           // The set is the UNION of the BigQuery and Spanner GoogleSQL reserved
           // lists so one table serves both generators. Both were checked
           // against the published lexical-structure docs (2026-08-30); they
           // differ only in QUALIFY (BigQuery reserves it, Spanner does not --
           // over-quoting on Spanner is harmless) and both reserve GRAPH_TABLE.
           // GRAPH_TABLE was verified live: rejected bare, accepted quoted. The
           // @polyglot-sql/sdk engine's reserved set diverges from this in BOTH
           // directions -- it misses EXTRACT and over-quotes
           // user/view/column/references -- so it is deliberately not the oracle.
           // These cases pin our set so the hand-kept list cannot silently drift.
           const MUST_QUOTE = [
             'Order', 'Group', 'From', 'Select', 'End', 'Range', 'Hash', 'All',
             'Extract', 'Within', 'Qualify', 'Rollup', 'Graph_Table',
           ];
           const MUST_STAY_BARE = [
             'Customer', 'order_id', 'segment', 'revenue',
             // keywords that are NOT reserved in BigQuery and must stay bare,
             // including ones the transpiler wrongly quotes:
             'key', 'value', 'source', 'user', 'view', 'column', 'references',
           ];
           test('reserved words are quoted', () => {
             for (const n of MUST_QUOTE) {
               expect(quoteIfReserved(n)).toBe(`\`${n}\``);
             }
           });
           test('non-reserved identifiers stay bare', () => {
             for (const n of MUST_STAY_BARE) expect(quoteIfReserved(n)).toBe(n);
           });
         });


describe('leadingDmlVerb', () => {
  test('reads the verb past both line-comment forms', () => {
    // GoogleSQL takes `#` as well as `--`, and action DML runs against
    // Spanner. A `#` comment mentioning another verb used to hand that verb
    // back, which costs in the expensive direction: the INSERT exemption is
    // lost and a legitimate zero-row INSERT is refused.
    expect(leadingDmlVerb('# update the audit trail\nINSERT INTO t VALUES (1)'))
        .toBe('INSERT');
    expect(leadingDmlVerb('# @before\rINSERT INTO orders (id) VALUES (@id)'))
        .toBe('INSERT');
    expect(leadingDmlVerb('-- update the audit trail\nINSERT INTO t VALUES (1)'))
        .toBe('INSERT');
  });

  test('reads past a block comment and a CTE', () => {
    expect(leadingDmlVerb('/* delete later */ UPDATE t SET a = 1'))
        .toBe('UPDATE');
    expect(leadingDmlVerb('WITH x AS (SELECT 1) UPDATE t SET a = 1'))
        .toBe('UPDATE');
    expect(leadingDmlVerb(
               'WITH s AS (SELECT doc #>> \'{k}\' AS k FROM customer) ' +
                   'UPDATE customer SET note = s.k FROM s WHERE c_key = @id',
               'ALLOYDB'))
        .toBe('UPDATE');
    expect(leadingDmlVerb(
               '/* outer /* inner */ DELETE */ SELECT * FROM customer',
               'ALLOYDB'))
        .toBe('');
  });

  test('a quoted literal is not a verb', () => {
    expect(leadingDmlVerb("UPDATE t SET note = 'DELETE'")).toBe('UPDATE');
  });

  test('a statement holding no DML verb reads as none', () => {
    expect(leadingDmlVerb('SELECT * FROM t')).toBe('');
    expect(leadingDmlVerb('# nothing here')).toBe('');
  });
});


describe('referencedParameters', () => {
  test('ignores @name inside -- and /* */ comments, including \\r line endings and EOF',
       () => {
         expect(referencedParameters(
                    'UPDATE orders SET status = @status -- @note is optional'))
             .toEqual(['status']);
         expect(referencedParameters(
                    'UPDATE orders SET status = @status /* @note */'))
             .toEqual(['status']);
         expect(referencedParameters(
                    '-- @before\nUPDATE orders SET status = @status\n/* @after */'))
             .toEqual(['status']);
         expect(referencedParameters(
                    'UPDATE orders -- @before\rSET status = @status'))
             .toEqual(['status']);
         expect(referencedParameters(
                    'UPDATE orders SET status = @status /* @unterminated'))
             .toEqual(['status']);
         // GoogleSQL block comments do not nest.
         expect(referencedParameters('SELECT @y1 /* /* @n1 */ + @y2'))
             .toEqual(['y1', 'y2']);
         // An apostrophe inside a comment never opens a string literal.
         expect(referencedParameters(
                    '-- don\'t bind @note\n' +
                    'UPDATE orders SET status = @status, kind = \'rush\''))
             .toEqual(['status']);
       });

  test('treats # as a comment in GoogleSQL and as an operator in PostgreSQL/AlloyDB',
       () => {
         expect(referencedParameters(
                    'UPDATE orders SET status = @status # @note is optional'))
             .toEqual(['status']);
         expect(referencedParameters(
                    '# @before\rINSERT INTO orders (id) VALUES (@id)', 'SPANNER'))
             .toEqual(['id']);
         expect(referencedParameters(
                    'UPDATE orders SET doc = doc #- \'{draft}\' WHERE id = @id',
                    'ALLOYDB'))
             .toEqual(['id']);
         expect(referencedParameters(
                    'UPDATE orders SET doc = doc #- \'{draft}\' WHERE id = @id',
                    'POSTGRES'))
             .toEqual(['id']);
       });

  test('handles GoogleSQL string/raw/triple literals and backticked identifiers',
       () => {
         expect(referencedParameters(
                    'UPDATE `my@table` SET email = \'a@b.com\', ' +
                    'note = \'it\\\'s @nobody\', id = @id'))
             .toEqual(['id']);
         expect(referencedParameters(
                    'UPDATE customer SET a = \'\'\'don\'t @bind\'\'\', ' +
                    'b = """say "hi" to @nobody""", ' +
                    'pat = r\'it\\\'s @skip\', esc = r\'\\\'\', ' +
                    'dir = r\'\'\'C:\\\\\'\'\', ' +
                    'bytes = b\'it\\\'s @skip\' WHERE id = @id -- \''))
             .toEqual(['id']);
         expect(referencedParameters('SELECT \'\'\'a\\\'\'\' @n1\'\'\', @y1'))
             .toEqual(['y1']);
       });

  test('handles PostgreSQL/AlloyDB quotes, E\'...\', dollar-quotes, and nested comments',
       () => {
         // Single backslash does not escape `'` in standard PG strings (even
         // after a keyword ending in E); `''''` is a complete literal.
         expect(referencedParameters(
                    'DELETE FROM "user@table" WHERE path LIKE\'C:\\\' ' +
                        'AND quote = \'\'\'\' AND note = \'it\'\'s @nobody\' ' +
                        'AND id = @id',
                    'POSTGRES'))
             .toEqual(['id']);
         expect(referencedParameters(
                    'UPDATE t SET body = E\'it\'\'s \\\'@nobody\\\'\' WHERE id = @id',
                    'POSTGRES'))
             .toEqual(['id']);
         expect(referencedParameters(
                    'UPDATE customer SET note = E\'first line\\n\'\n' +
                        '  -- comment\n' +
                        '  \'it\\\'s @note\' WHERE c_key = @id -- ' +
                        '-'.repeat(60),
                    'POSTGRES'))
             .toEqual(['id']);
         // Nested block comments, ` operator, $-identifiers, and $tag$ strings.
         expect(referencedParameters(
                    '/* outer /* inner */ @skip */ UPDATE t SET x = a ` b, ' +
                        'col$a$b = $$@skip$$, fn = $fn$a $$ @skip $$ b$fn$, ' +
                        's = e\'it\\\'s @skip\' WHERE id = $1 AND k = @id',
                    'ALLOYDB'))
             .toEqual(['id']);
         expect(referencedParameters('SELECT $1$$@id', 'POSTGRES'))
             .toEqual([]);
         expect(referencedParameters(
                    '/* outer /* inner */ @ignored', 'POSTGRES'))
             .toEqual([]);
       });

  // GoogleSQL reads a parameter's name after any spaces or comments, and in
  // backticks, but not after a string.
  test.each([
    'UPDATE t SET a = @ note',
    'UPDATE t SET a = @\n  note',
    'UPDATE t SET a = @ -- c\n note',
    'UPDATE t SET a = @`note`',
    'UPDATE t SET a = @ /* c */ `note`',
    'UPDATE t SET a = @`no\\x74e`',
    "UPDATE t SET a = @'x' WHERE b = @note",
  ])('reads %p as binding note', sql => {
    expect(referencedParameters(sql)).toEqual(['note']);
  });

  test('reads a PostgreSQL parameter only directly after the @', () => {
    expect(referencedParameters('UPDATE t SET a = @ note', 'POSTGRES')).toEqual([]);
  });

  test('returns distinct parameter names in order and ignores @@ and bare @',
       () => {
         expect(referencedParameters(
                    'UPDATE account SET balance = balance - -@amount_1 ' +
                    'WHERE account_id = @_source AND @amount_1 > 0 ' +
                    'AND tz = @@time_zone'))
             .toEqual(['amount_1', '_source']);
         expect(referencedParameters(
                    'DELETE FROM docs WHERE tsv @@ plainto_tsquery(@query) ' +
                        'AND x@@y',
                    'POSTGRES'))
             .toEqual(['query']);
         expect(referencedParameters('SELECT @1, @')).toEqual([]);
       });
});

describe('decodeGoogleSqlQuotedIdentifier', () => {
  test.each([
    ['`order_id`', 'order_id'],
    ['`\\a\\b\\f\\n\\r\\t\\v\\\\\\?\\\'\\"\\``', '\x07\x08\x0c\n\r\t\x0b\\?\'\"`'],
    ['`order\\x5fid`', 'order_id'],
    ['`\\X41\\x7a`', 'Az'],
    ['`order\\u005Fid`', 'order_id'],
    ['`\\u03B1`', '\u03B1'],
    ['`order\\U0000005fid`', 'order_id'],
    ['`\\U0001F600`', '\u{1F600}'],
    ['`order\\137id`', 'order_id'],
    ['`\\000\\377`', '\x00\xff'],
    ['`a\\\\b`', 'a\\b'],
    ['`a\\\\`', 'a\\'],
  ] as const)('decodes %s', (token, want) => {
    expect(decodeGoogleSqlQuotedIdentifier(token)).toBe(want);
  });

  test.each([
    '', 'order_id', '``', '`a``b`', '`a\\`', '`a\nb`', '`a\rb`',
    '`a\\qb`', '`\\12`', '`\\400`', '`\\078`', '`\\x5`', '`\\x5g`',
    '`\\u005`', '`\\uD800`', '`\\uDFFF`', '`\\U0000D800`', '`\\U00110000`',
    '`\\U0000005`',
  ])('rejects invalid token %j', (token) => {
    expect(decodeGoogleSqlQuotedIdentifier(token)).toBeUndefined();
  });
});

describe('spannerVolatileFunction', () => {
  const ALL_VOLATILE = [
    'RAND', 'GENERATE_UUID', 'NEW_UUID', 'GET_NEXT_SEQUENCE_VALUE',
    'GET_INTERNAL_SEQUENCE_STATE', 'GET_TABLE_COLUMN_IDENTITY_STATE',
    'ML_PREDICT_ROW', 'SPELL_CORRECT', 'SNIPPET',
    'TOKENIZE_FULLTEXT', 'TOKENIZE_SUBSTRING',
    'KEYS.NEW_KEYSET', 'KEYS.ROTATE_KEYSET', 'KEYS.NEW_WRAPPED_KEYSET',
    'KEYS.ROTATE_WRAPPED_KEYSET', 'KEYS.REWRAP_KEYSET',
    'AEAD.ENCRYPT', 'AEAD.ENVELOPE_ENCRYPT',
    'AI.CLASSIFY', 'AI.EMBED_ARRAY', 'AI.GENERATE', 'AI.IF', 'AI.SCORE',
    'OBJ.FETCH_METADATA',
  ];

  test.each(ALL_VOLATILE)('detects %s bare, lowercased, SAFE-prefixed, and backticked', (fn) => {
    const parts = fn.split('.');
    const quoted = parts.map(p => `\`${p.toLowerCase()}\``).join(' . ');
    expect(spannerVolatileFunction(`${fn}()`)).toBe(fn);
    expect(spannerVolatileFunction(`COALESCE(SAFE.${fn.toLowerCase()}(x), 'a')`)).toBe(fn);
    expect(spannerVolatileFunction(`CASE WHEN ok THEN \`SAFE\`.${quoted} /* c */ (1) END`)).toBe(fn);
  });

  test('decodes escaped backtick identifiers in volatile calls', () => {
    expect(spannerVolatileFunction('`RA\\x4ED`()')).toBe('RAND');
    expect(spannerVolatileFunction('`AI`.`GENER\\u0041TE`(\'hi\')')).toBe('AI.GENERATE');
  });

  test.each([
    'CURRENT_DATE()',
    'CURRENT_TIMESTAMP()',
    'ABS(amount)',
    'rand',
    't.RAND',
    '`RAND()`',
    "'RAND()'",
    '"AI.GENERATE()"',
    "'''NEW_UUID()'''",
    "r'GENERATE_UUID()'",
    '-- RAND()\ncol',
    '# GENERATE_UUID()\ncol',
    '/* AEAD.ENCRYPT(a, b) */ col',
    'my_schema.RAND()',
    '`KEYS.NEW_KEYSET`()',
    'STRUCT(qty AS units, status AS state)',
  ])('ignores non-volatile expression %s', (expr) => {
    expect(spannerVolatileFunction(expr)).toBeUndefined();
  });
});
