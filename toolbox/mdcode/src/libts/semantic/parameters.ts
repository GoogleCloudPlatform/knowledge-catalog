// Leaf helpers for action parameter optionality, scalar type checking, store
// type codes and message sentences -- shared by deploy-time validation and
// run-time execution without pulling store clients into the validation layer.

import {ActionParameter} from './ir';

export function isParameterRequired(param: ActionParameter): boolean {
  if (param.required !== undefined) return param.required;
  return param.default === undefined;
}

export function storeCodeFor(dataType: string): string {
  switch (dataType) {
    case 'Integer':
      return 'INT64';
    case 'Float':
      return 'FLOAT64';
    case 'Decimal':
      return 'NUMERIC';
    case 'Boolean':
      return 'BOOL';
    case 'Date':
      return 'DATE';
    case 'DateTime':
    case 'DateTimeTz':
      return 'TIMESTAMP';
    default:
      return 'STRING';
  }
}

// Ends a fragment that is about to be followed by another sentence.
export function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

// `text` and then `next`, on the same line, or after a blank line when `text`
// has several lines.
export function followedBy(text: string, next: string): string {
  return `${text}${text.includes('\n') ? '\n\n' : ' '}${next}`;
}

// `text` with Spanner's escapes read in one pass from left to right.
function spannerUnescaped(text: string): string {
  const escapes: Record<string, string> = {n: '\n', r: '\r', t: '\t'};
  return text.replace(/\\([\\nrt"'])/g, (_, c: string) => escapes[c] ?? c);
}

// `message` without the two lines a store ends it with when it repeats the
// statement: the line of the statement that holds the error, and a line of
// spaces with a caret under the bad token. The line before them ends with the
// position, written as `[at line:column]`. The lines kept are joined with real
// line breaks. A message that does not end this way comes back as the store
// sent it. Spanner repeats the statement only after the position. A message
// that ends with a caret line but gives no position keeps every line, because
// the caret is then the only pointer to the error.
//
// A message with no real line break has Spanner's escapes read first, because
// Spanner's top-level `error.message` escapes its text once more. That form
// writes a line break, a carriage return and a tab as a backslash followed by
// n, r and t. It puts a backslash before each backslash and quote in the text.
// Any other backslash stays as written. The text read is trimmed at its end,
// as the message already is. Only the lines kept come back with their escapes
// read. A message that does not end with the repeated statement keeps its
// escapes, so BigQuery's `Invalid NUMERIC literal: "a\nb"` keeps its backslash
// and n.
function withoutRepeatedStatement(message: string): string {
  const text =
      message.includes('\n') ? message : spannerUnescaped(message).trimEnd();
  const lines = text.split('\n');
  const n = lines.length;
  if (n < 3 || !/\[at \d+:\d+\]\s*$/.test(lines[n - 3]) ||
      !/^\s*\^\s*$/.test(lines[n - 1])) {
    return message;
  }
  return lines.slice(0, -2).join('\n').trimEnd();
}

// An API error's message as a sentence, or the HTTP status when the message is
// empty. The message keeps every line except the statement line and caret line
// that a store can add at its end. Those two lines are left out because the
// position already says where the error is. For an action's statement, the
// author also has the statement open in their file. The lines kept can list the
// argument types and each signature that did not match, as they do after "No
// matching signature for function SUBSTR".
export function storeMessage(
    message: string|undefined, status: number): string {
  const text = (message ?? '').trim();
  if (!text) return `HTTP ${status}.`;
  return sentence(withoutRepeatedStatement(text));
}

// What temporal parameters accept. DateTime is strictly civil (no timezone or
// offset); DateTimeTz requires RFC 3339 syntax (`Z`/`z` or colon-separated
// `±HH:MM`, colon also required by SQL:2003) with offsets within -14:00..+14:00
// (BigQuery, Spanner, and XSD `dateTimeStamp` bounds) and UTC instants in
// 0001..9999 (SQL:2003, BigQuery, and Spanner); Time is time-of-day with no
// date or timezone. BigQuery accepts offsets in this range natively, and a
// Spanner runtime normalizes them to UTC `Z`.
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_TIME = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/;
const DATE_TIME =
    /^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/;
const RFC3339_TIMESTAMP =
    /^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:([Zz])|([-+])(\d{2}):(\d{2}))$/;

const MIN_UTC_TIMESTAMP_MS = Date.parse('0001-01-01T00:00:00Z');
const MAX_UTC_TIMESTAMP_MS = Date.parse('9999-12-31T23:59:59Z');
const MIN_INT64 = -9223372036854775808n;
const MAX_INT64 = 9223372036854775807n;
const MAX_NUMERIC_WHOLE_DIGITS = 29;
const MAX_NUMERIC_FRACTIONAL_DIGITS = 9;

// Whether `text` is a calendar day within years 0001..9999 (SQL:2003, BigQuery,
// and Spanner) written as YYYY-MM-DD. `Date.parse` answers neither question: it
// accepts '03/04/2026', and it reads '2026-02-30' as the second of March rather
// than rejecting it. A round trip answers both, because a day that rolled over
// comes back written differently.
function isCalendarDay(text: string): boolean {
  if (!ISO_DATE.test(text) || text.startsWith('0000-')) return false;
  const utc = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(utc.getTime()) && utc.toISOString().startsWith(text);
}

function isValidClock(hh: number, mm: number, ss: number): boolean {
  return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59 && ss >= 0 && ss <= 59;
}

function isValidOffset(offH: number, offM: number): boolean {
  return offH >= 0 && offH <= 14 && offM >= 0 && offM <= 59 &&
      (offH < 14 || offM === 0);
}

function isValidDateTimeTz(text: string): boolean {
  const m = RFC3339_TIMESTAMP.exec(text);
  if (!m || !isCalendarDay(m[1]) ||
      !isValidClock(Number(m[2]), Number(m[3]), Number(m[4]))) {
    return false;
  }
  let offsetMinutes = 0;
  if (m[5] === undefined) {
    const offH = Number(m[7]);
    const offM = Number(m[8]);
    if (!isValidOffset(offH, offM)) return false;
    offsetMinutes = (m[6] === '-' ? -1 : 1) * (offH * 60 + offM);
  }
  const utcMs =
      Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`) - offsetMinutes * 60_000;
  return utcMs >= MIN_UTC_TIMESTAMP_MS && utcMs <= MAX_UTC_TIMESTAMP_MS;
}

export interface ScalarBindOptions {
  // Entity that declares a projected field (resolving inheritance to the
  // supertype so recovery advice never tells a subtype to redeclare datatype).
  declaringEntity?: string;
  // True when a SQL action targets Spanner, where omitting the timezone on a
  // DateTime default would immediately fail storeDefaultError.
  spannerSql?: boolean;
}

function projectedFieldTarget(
    param: ActionParameter, declaringEntity?: string): string|undefined {
  if (!param.concept || !param.field) return undefined;
  return `'${declaringEntity ?? param.concept}.${param.field}'`;
}

/**
 * One value, parsed to the store type its declared ontology type implies.
 *
 * Exported because a read has the same problem a write does: a filter on a
 * typed column has to be bound AS that type, or the predicate needs a cast and
 * no index can answer it. Sharing this also means one answer to what counts as
 * an Integer or a Date, rather than one for writes and another for reads.
 */
export function bindScalar(
    param: ActionParameter, raw: unknown, opts: ScalarBindOptions = {}):
    {value: unknown; code: string}|{error: string} {
  // A parameter whose type resolved to nothing. The loader warns and validate
  // refuses to push such a model, so this is reached only through the library
  // entry point -- and there is no type to parse the value against, so there
  // is nothing to bind.
  const type = param.type;
  if (type === undefined) {
    return {
      error: `Action parameter '${param.name}' has no type: it states no ` +
          `scalar 'type' and projects no field that supplies one, so a value ` +
          `cannot be bound to it.`,
    };
  }
  // Everything below stringifies the value before matching it against the
  // type, which is what lets a JSON `"12347"` bind as an Integer. An object or
  // an array has a string form too -- `[object Object]` -- and it would sail
  // through as a String and be written to the store verbatim. A parameter
  // carries ONE scalar, so a composite is refused here rather than flattened.
  if (raw !== undefined && raw !== null && typeof raw === 'object') {
    return {
      error: `Action parameter '${param.name}' (${type}) was given ${
                 Array.isArray(raw) ? 'a list' :
                                      'an object'}, but a parameter ` +
          `carries a single scalar value.`,
    };
  }
  // An empty String IS a value: `--arg memo=` is the caller saying the memo is
  // blank, which is a different statement from not passing one. For every
  // other type there is no value empty text could be, so it stays an error.
  if (raw === undefined || raw === null ||
      (`${raw}`.trim() === '' && type !== 'String')) {
    return {
      error: `Action parameter '${param.name}' (${type}) was not given ` +
          `a value.`,
    };
  }
  const text = `${raw}`.trim();
  const code = storeCodeFor(type);
  switch (type) {
    case 'Integer':
      if (!/^[-+]?\d+$/.test(text)) {
        return {error: `'${param.name}' is an Integer, but '${text}' is not.`};
      }
      // INT64 travels as a string over the REST surface; a JSON number would
      // lose precision above 2^53.
      return {value: text, code};
    case 'Float':
      if (!Number.isFinite(Number(text))) {
        return {error: `'${param.name}' is a Float, but '${text}' is not.`};
      }
      return {value: Number(text), code};
    case 'Decimal':
      if (!/^[-+]?\d+(\.\d+)?$/.test(text)) {
        return {error: `'${param.name}' is a Decimal, but '${text}' is not.`};
      }
      // NUMERIC travels as a string, for the same reason: an exact decimal
      // routed through a JSON number stops being exact.
      return {value: text, code};
    case 'Boolean':
      if (!/^(true|false)$/i.test(text)) {
        return {error: `'${param.name}' is a Boolean, but '${text}' is not.`};
      }
      return {value: /^true$/i.test(text), code};
    case 'Date':
      // Spanner reads a DATE as YYYY-MM-DD and nothing else. '03/04/2026' is
      // the fourth of March to one reader and the third of April to another,
      // so the shape is checked -- and then the calendar, because a shape is
      // not a day.
      if (!isCalendarDay(text)) {
        return {
          error: `'${param.name}' is a Date, but '${
              text}' is not one. Dates are written YYYY-MM-DD.`,
        };
      }
      return {value: text, code};
    case 'Time': {
      const m = ISO_TIME.exec(text);
      if (!m || !isValidClock(Number(m[1]), Number(m[2]), Number(m[3]))) {
        return {
          error: `'${param.name}' is a Time, but '${
              text}' is not a time of day. Times are written HH:MM:SS without ` +
              `a date or timezone.`,
        };
      }
      return {value: text, code};
    }
    case 'DateTime': {
      const m = DATE_TIME.exec(text);
      if (!m || !isCalendarDay(m[1]) ||
          !isValidClock(Number(m[2]), Number(m[3]), Number(m[4]))) {
        const target = projectedFieldTarget(param, opts.declaringEntity);
        if (opts.spannerSql) {
          const action = target ? `Change ${target} to DateTimeTz` :
                                  'Use DateTimeTz';
          return {
            error: isValidDateTimeTz(text) ?
                `'${param.name}' is a DateTime, which has no timezone, but '${
                    text}' includes one. ${action} (Spanner binds DateTime ` +
                    `as TIMESTAMP, which requires a timezone).` :
                `'${param.name}' is a DateTime, but '${
                    text}' is not a date and time. ${action} with a ` +
                    `timestamp like 2026-03-04T10:00:00Z, or omit the ` +
                    `default (Spanner binds DateTime as TIMESTAMP, which ` +
                    `requires a timezone).`,
          };
        }
        return {
          error: isValidDateTimeTz(text) ?
              `'${param.name}' is a DateTime, which has no timezone, but '${
                  text}' includes one. Omit the timezone or ${
                  target ? `change ${target} to DateTimeTz` :
                           'use DateTimeTz'}.` :
              `'${param.name}' is a DateTime, but '${
                  text}' is not a date and time. Write it like ` +
                  `2026-03-04T10:00:00 without a timezone.`,
        };
      }
      return {value: text, code};
    }
    case 'DateTimeTz':
      if (!isValidDateTimeTz(text)) {
        return {
          error: `'${param.name}' is a ${type}, but '${
                     text}' is not a timestamp. Timestamps are written like ` +
              `2026-03-04T10:00:00Z, with the zone.`,
        };
      }
      return {value: text, code};
    default:
      // `raw`, not `text`. The trim above exists to parse a number or a date
      // off a command line; a String parameter is not parsed, it IS the value.
      // Trimming here would store `see ticket` for `--arg memo=" see ticket "`
      // -- the caller's text altered on the way to the store, by a rule
      // nothing states.
      return {value: `${raw}`, code};
  }
}

function temporalPrecisionError(
    name: string, text: string, storeName: string, sqlType: string,
    maxDigits: number): string|undefined {
  const frac = /\.(\d+)/.exec(text)?.[1].length ?? 0;
  return frac > maxDigits ?
      `'${name}' has ${frac} fractional second digits, but ${
          storeName} ${sqlType} allows at most ${maxDigits}.` :
      undefined;
}

/**
 * Returns an error when `param.default` does not fit the SQL type limits of
 * `store`, or `undefined` when it fits or has no valid scalar default.
 */
export function storeDefaultError(
    param: ActionParameter, store: 'bigquery'|'spanner',
    declaringEntity?: string): string|undefined {
  if (param.default === undefined || param.default === null ||
      param.type === undefined || 'error' in bindScalar(param, param.default)) {
    return undefined;
  }
  const text = `${param.default}`.trim();
  const storeName = store === 'bigquery' ? 'BigQuery' : 'Spanner';
  switch (param.type) {
    case 'Integer': {
      const value = BigInt(text.startsWith('+') ? text.slice(1) : text);
      return value < MIN_INT64 || value > MAX_INT64 ?
          `'${param.name}' overflows ${storeName} INT64 ` +
              `(${MIN_INT64} to ${MAX_INT64}).` :
          undefined;
    }
    case 'Decimal': {
      const [rawWhole, rawFrac = ''] = text.replace(/^[-+]/, '').split('.');
      const whole = rawWhole.replace(/^0+/, '');
      const frac = rawFrac.replace(/0+$/, '');
      return whole.length > MAX_NUMERIC_WHOLE_DIGITS ||
              frac.length > MAX_NUMERIC_FRACTIONAL_DIGITS ?
          `'${param.name}' exceeds ${storeName} NUMERIC limits (at most ` +
              `${MAX_NUMERIC_WHOLE_DIGITS} whole digits and ` +
              `${MAX_NUMERIC_FRACTIONAL_DIGITS} fractional digits).` :
          undefined;
    }
    case 'DateTime': {
      const target = projectedFieldTarget(param, declaringEntity);
      const useTz = target ? `Change ${target} to DateTimeTz` : 'Use DateTimeTz';
      return store === 'spanner' ?
          `'${param.name}' is a civil DateTime, but Spanner has no DATETIME ` +
              `type and binds DateTime as TIMESTAMP, which requires a ` +
              `timezone. ${useTz} with a timezone offset or omit the ` +
              `default.` :
          temporalPrecisionError(param.name, text, storeName, 'DATETIME', 6);
    }
    case 'Time':
      return store === 'bigquery' ?
          temporalPrecisionError(param.name, text, storeName, 'TIME', 6) :
          undefined;
    case 'DateTimeTz':
      return temporalPrecisionError(
          param.name, text, storeName, 'TIMESTAMP',
          store === 'bigquery' ? 6 : 9);
    default:
      return undefined;
  }
}
