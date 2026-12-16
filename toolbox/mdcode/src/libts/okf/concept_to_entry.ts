// Bidirectional conversion between a Dataplex `Entry` and an OKF `Concept`.

import * as dataplex from '../gcp/dataplex';
import {
  assertResidueOnly,
  buildResidue,
  DEFAULT_DOCUMENT_ENTRY_TYPE,
  DOCUMENT_ASPECT_KEY,
  OVERVIEW_ASPECT_KEY,
  QUERY_FACET_ASPECT_KEY,
  QUERY_FACET_ENTRY_TYPE,
  QUERY_TEMPLATE_ASPECT_KEY,
  QUERY_TEMPLATE_ENTRY_TYPE,
  VALUE_SEARCH_ASPECT_KEY,
  VALUE_SEARCH_ENTRY_TYPE,
  typeFacetKey,
} from './catalog_residue';
import {Concept, EXTRA_KEY, RESIDUE_KEY} from './concept';
import {appendOkfMetadata, splitOkfMetadata} from './okf_metadata';

export class ConceptError extends Error {}

function mapping(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** Valid parameter keys on `query-template` and `query-facet` aspects. */
const ALLOWED_QUERY_PARAM_KEYS = new Set([
  'name',
  'type',
  'dataType',
  'description',
  'sampleValues',
  'targets',
]);

/** Derives `<project>.<location>.<shortType>` from an entry type resource name. */
function aspectKeyForEntryType(entryType: string): string | undefined {
  const m = entryType.match(
    /^projects\/([^/]+)\/locations\/([^/]+)\/entryTypes\/([^/]+)$/,
  );
  return m ? `${m[1]}.${m[2]}.${m[3]}` : undefined;
}

function findQueryContextAspectKey(
  aspectsMap: Record<string, unknown>,
  shortName: 'query-template' | 'query-facet' | 'value-search',
  entryType?: string,
): string | undefined {
  const derived = entryType ? aspectKeyForEntryType(entryType) : undefined;
  if (derived && derived in aspectsMap) return derived;
  const prodKey = `dataplex-types.global.${shortName}`;
  if (prodKey in aspectsMap) return prodKey;
  return Object.keys(aspectsMap).find((k) =>
    k.endsWith(`.global.${shortName}`),
  );
}

/** Converts `<project>.<location>.<shortName>` to `projects/<project>/locations/<location>/entryTypes/<shortName>`. */
function entryTypeFromAspectKey(aspectKey: string): string | undefined {
  const m = aspectKey.match(/^([^.]+)\.([^.]+)\.([^.]+)$/);
  return m ? `projects/${m[1]}/locations/${m[2]}/entryTypes/${m[3]}` : undefined;
}

function sanitizeQueryParameters(
  rawParams: unknown[],
  conceptId: string,
  aspectKey: string,
): Record<string, unknown>[] {
  return rawParams.map((rawParam, idx) => {
    const param = mapping(rawParam);
    const cleaned: Record<string, unknown> = {};
    const stripped: string[] = [];
    for (const [k, v] of Object.entries(param)) {
      if (ALLOWED_QUERY_PARAM_KEYS.has(k)) {
        cleaned[k] = v;
      } else {
        stripped.push(k);
      }
    }
    if (stripped.length) {
      console.warn(
        `[kcmd] ${conceptId}: stripping unsupported parameter key(s) ${stripped.join(', ')} on parameters[${idx}]`,
      );
    }
    const paramType = text(cleaned['type']);
    if (paramType && !VALID_QUERY_TEMPLATE_PARAM_TYPES.has(paramType)) {
      throw new ConceptError(
        `${conceptId}: ${aspectKey}.parameters[${idx}].type '${paramType}' is invalid; must be one of ${[...VALID_QUERY_TEMPLATE_PARAM_TYPES].join(', ')}`,
      );
    }
    return cleaned;
  });
}

function headingTitle(body: string): string | undefined {
  for (const line of body.split(/\r?\n/)) {
    const m = line.match(/^#\s+(.+?)\s*$/);
    if (m && m[1]) return m[1];
  }
  return undefined;
}

/** Valid Dataplex `query-template` aspect `parameters[].type` enum values. */
export const VALID_QUERY_TEMPLATE_PARAM_TYPES = new Set([
  'BOOLEAN',
  'NUMBER',
  'STRING',
  'BYTES',
  'DATETIME',
  'TIMESTAMP',
  'GEOSPATIAL',
  'STRUCT',
  'RANGE',
]);

/** Maps OKF human-readable `type` labels to Dataplex `document.type` slugs. */
export function normalizeOkfDocType(rawType: string): string {
  const norm = rawType
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  if (norm === 'context-set' || norm === 'knowledge-base-root') {
    return 'context-set';
  }
  if (norm === 'knowledge-base-index' || norm === 'index') {
    return 'knowledge-base-index';
  }
  if (
    norm === 'table' ||
    norm === 'bigquery-table' ||
    norm === 'table-context'
  ) {
    return 'table-context';
  }
  return norm || 'document';
}

function bodyContent(body: string, hadTrailingNewline: boolean): string {
  if (hadTrailingNewline) return body;
  return body.endsWith('\n') ? body.slice(0, -1) : body;
}

function conceptTypeOf(entry: dataplex.Entry): string {
  const key = typeFacetKey(entry.entryType);
  if (key) {
    const label = entry.aspects?.[key]?.data?.['type'];
    if (typeof label === 'string' && label) return label;
  }
  return entry.entryType?.split('/').pop() || 'concept';
}

export function entryToConcept(entry: dataplex.Entry, id: string): Concept {
  const source = entry.entrySource ?? {};
  const frontmatter: Record<string, unknown> = {type: conceptTypeOf(entry)};
  if (source.displayName) frontmatter['title'] = source.displayName;
  if (source.description) frontmatter['description'] = source.description;
  if (source.resource) frontmatter['resource'] = source.resource;

  const overview = entry.aspects?.[OVERVIEW_ASPECT_KEY];
  const content =
    typeof overview?.data?.['content'] === 'string'
      ? (overview.data['content'] as string)
      : '';
  const {body, metadata} = splitOkfMetadata(content);
  Object.assign(frontmatter, metadata);

  const residue = buildResidue(entry, OVERVIEW_ASPECT_KEY, body);
  if (residue) frontmatter[RESIDUE_KEY] = residue;
  assertResidueOnly(frontmatter);

  return {id, frontmatter, body};
}

export function conceptToEntry(
  concept: Concept,
  entryGroup: string,
): dataplex.Entry {
  const frontmatter = concept.frontmatter;
  assertResidueOnly(frontmatter);

  const residue = mapping(frontmatter[RESIDUE_KEY]);
  const extra = mapping(frontmatter[EXTRA_KEY]);
  const extraResource = mapping(extra['resource']);

  const residueEntryType = text(residue['entryType']);
  const extraEntryType = text(extra['type']);
  const rawExplicitType = residueEntryType ?? extraEntryType;
  const extraAspects = mapping(extra['aspects']);
  const residueAspects = mapping(residue['aspects']);
  const normalizedFrontmatterType = normalizeOkfDocType(
    text(frontmatter['type']) ?? '',
  );
  const queryTemplateAspectKey =
    findQueryContextAspectKey(residueAspects, 'query-template') ??
    findQueryContextAspectKey(extraAspects, 'query-template');
  const queryFacetAspectKey =
    findQueryContextAspectKey(residueAspects, 'query-facet') ??
    findQueryContextAspectKey(extraAspects, 'query-facet');
  const valueSearchAspectKey =
    findQueryContextAspectKey(residueAspects, 'value-search') ??
    findQueryContextAspectKey(extraAspects, 'value-search');
  let inferredQueryContextType: string | undefined;
  if (!rawExplicitType) {
    if (
      queryTemplateAspectKey &&
      normalizedFrontmatterType === 'query-template'
    ) {
      inferredQueryContextType =
        entryTypeFromAspectKey(queryTemplateAspectKey) ??
        QUERY_TEMPLATE_ENTRY_TYPE;
    } else if (
      queryFacetAspectKey &&
      (normalizedFrontmatterType === 'query-facet' ||
        normalizedFrontmatterType === 'facet')
    ) {
      inferredQueryContextType =
        entryTypeFromAspectKey(queryFacetAspectKey) ?? QUERY_FACET_ENTRY_TYPE;
    } else if (
      valueSearchAspectKey &&
      normalizedFrontmatterType === 'value-search'
    ) {
      inferredQueryContextType =
        entryTypeFromAspectKey(valueSearchAspectKey) ?? VALUE_SEARCH_ENTRY_TYPE;
    }
  }
  const normalizedExplicitType = rawExplicitType ?? inferredQueryContextType;
  const isQueryTemplate = Boolean(
    normalizedExplicitType?.endsWith('/entryTypes/query-template'),
  );
  const isQueryFacet = Boolean(
    normalizedExplicitType?.endsWith('/entryTypes/query-facet'),
  );
  const isValueSearch = Boolean(
    normalizedExplicitType?.endsWith('/entryTypes/value-search'),
  );
  const isQueryContext = isQueryTemplate || isQueryFacet || isValueSearch;
  const defaultedEntryType = !normalizedExplicitType;

  const isRootIndex = concept.id === 'index';
  const isDirIndex = concept.id.endsWith('/index');

  const rawConceptType = text(frontmatter['type']);
  let conceptType = rawConceptType;
  if (!conceptType && defaultedEntryType) {
    if (isRootIndex) {
      conceptType = 'knowledge-base';
    } else if (isDirIndex) {
      conceptType = 'knowledge-base-index';
    } else {
      throw new ConceptError(
        `${concept.id}.md: a concept passed to conceptToEntry needs a non-empty \`type\` in its frontmatter.`,
      );
    }
  }

  const entryType = normalizedExplicitType ?? DEFAULT_DOCUMENT_ENTRY_TYPE;

  let resolvedId =
    text(residue['entryId']) ?? text(extra['entry_id']) ?? concept.id;
  if (
    defaultedEntryType &&
    !text(residue['entryId']) &&
    !text(extra['entry_id'])
  ) {
    if (isRootIndex) {
      resolvedId = 'agents';
    } else if (isDirIndex) {
      resolvedId = concept.id.slice(0, -'/index'.length);
    }
  }

  const entry: dataplex.Entry = {
    name: `${entryGroup}/entries/${resolvedId}`,
    entryType,
  };

  const explicitParent =
    text(residue['parentEntry']) ?? text(extraResource['parent']);
  if (explicitParent) {
    entry.parentEntry = explicitParent;
  } else if (defaultedEntryType) {
    if (isRootIndex) {
      // Root `index.md` (`agents`) is the top-level entry; no parentEntry.
    } else if (isDirIndex) {
      const slash = resolvedId.lastIndexOf('/');
      entry.parentEntry =
        slash !== -1
          ? `${entryGroup}/entries/${resolvedId.slice(0, slash)}`
          : `${entryGroup}/entries/agents`;
    } else {
      const slash = resolvedId.lastIndexOf('/');
      if (slash !== -1) {
        entry.parentEntry = `${entryGroup}/entries/${resolvedId.slice(0, slash)}`;
      }
    }
  }

  const source: Record<string, unknown> = {...mapping(residue['entrySource'])};
  for (const key of ['system', 'platform', 'location', 'ancestors', 'labels'] as const) {
    if (source[key] === undefined && extraResource[key] !== undefined) {
      source[key] = extraResource[key];
    }
  }
  const displayName =
    text(frontmatter['title']) ??
    (defaultedEntryType || isQueryContext
      ? headingTitle(concept.body)
      : undefined);
  const description = text(frontmatter['description']);
  const resource = text(frontmatter['resource']);
  if (displayName) source['displayName'] = displayName;
  if (description) source['description'] = description;
  if (resource) source['resource'] = resource;
  if (Object.keys(source).length) {
    entry.entrySource = source as dataplex.Entry['entrySource'];
  }

  const aspects: Record<string, {data: Record<string, unknown>}> = {};
  for (const [key, data] of Object.entries(mapping(extra['aspects']))) {
    const mapped = mapping(data);
    const inner =
      Object.keys(mapped).length === 1 && 'data' in mapped
        ? mapping(mapped['data'])
        : mapped;
    aspects[key] = {data: {...inner}};
  }
  for (const [key, data] of Object.entries(mapping(residue['aspects']))) {
    aspects[key] = {data: {...mapping(data)}};
  }

  // A type with no stashed aspect was read off the entry type, not an aspect,
  // unless the entry came from a pure OKF file (defaultedEntryType) or `extra`.
  const facetKey = typeFacetKey(entryType);
  const shortEntryType = entryType.split('/').pop();
  if (isQueryTemplate) {
    const qtKey =
      findQueryContextAspectKey(aspects, 'query-template', entryType) ??
      aspectKeyForEntryType(entryType) ??
      QUERY_TEMPLATE_ASPECT_KEY;
    const qtAspect = aspects[qtKey];
    if (!qtAspect) {
      throw new ConceptError(
        `${concept.id}: query-template entry requires aspect '${qtKey}'`,
      );
    }
    const qtData = qtAspect.data;
    for (const reqField of ['query', 'nlQuery', 'intent', 'sourceType'] as const) {
      if (!text(qtData[reqField])) {
        throw new ConceptError(
          `${concept.id}: ${qtKey}.${reqField} is required`,
        );
      }
    }
    if (Array.isArray(qtData['parameters'])) {
      qtData['parameters'] = sanitizeQueryParameters(
        qtData['parameters'],
        concept.id,
        qtKey,
      );
    }
    if (qtData['userManaged'] === undefined || qtData['userManaged'] === null) {
      qtData['userManaged'] = true;
    }
    delete aspects[DOCUMENT_ASPECT_KEY];
  } else if (isQueryFacet) {
    const qfKey =
      findQueryContextAspectKey(aspects, 'query-facet', entryType) ??
      aspectKeyForEntryType(entryType) ??
      QUERY_FACET_ASPECT_KEY;
    const qfAspect = aspects[qfKey];
    if (!qfAspect) {
      throw new ConceptError(
        `${concept.id}: query-facet entry requires aspect '${qfKey}'`,
      );
    }
    const qfData = qfAspect.data;
    for (const reqField of ['querySnippet', 'intent', 'sourceType'] as const) {
      if (!text(qfData[reqField])) {
        throw new ConceptError(
          `${concept.id}: ${qfKey}.${reqField} is required`,
        );
      }
    }
    if (Array.isArray(qfData['parameters'])) {
      qfData['parameters'] = sanitizeQueryParameters(
        qfData['parameters'],
        concept.id,
        qfKey,
      );
    }
    if (qfData['userManaged'] === undefined || qfData['userManaged'] === null) {
      qfData['userManaged'] = true;
    }
    delete aspects[DOCUMENT_ASPECT_KEY];
  } else if (isValueSearch) {
    const vsKey =
      findQueryContextAspectKey(aspects, 'value-search', entryType) ??
      aspectKeyForEntryType(entryType) ??
      VALUE_SEARCH_ASPECT_KEY;
    const vsAspect = aspects[vsKey];
    if (!vsAspect) {
      throw new ConceptError(
        `${concept.id}: value-search entry requires aspect '${vsKey}'`,
      );
    }
    const vsData = vsAspect.data;
    for (const reqField of ['query', 'sourceType'] as const) {
      if (!text(vsData[reqField])) {
        throw new ConceptError(
          `${concept.id}: ${vsKey}.${reqField} is required`,
        );
      }
    }
    const targets = vsData['targets'];
    if (
      !Array.isArray(targets) ||
      targets.length === 0 ||
      !targets.every((t) => text(t) !== undefined)
    ) {
      throw new ConceptError(
        `${concept.id}: ${vsKey}.targets must be a non-empty array of strings`,
      );
    }
    if (vsData['userManaged'] === undefined || vsData['userManaged'] === null) {
      vsData['userManaged'] = true;
    }
    delete aspects[DOCUMENT_ASPECT_KEY];
  } else if (defaultedEntryType) {
    const docType = normalizeOkfDocType(conceptType ?? 'document');
    aspects[DOCUMENT_ASPECT_KEY] = {
      data: {type: docType, ...(aspects[DOCUMENT_ASPECT_KEY]?.data ?? {})},
    };
  } else if (
    conceptType &&
    facetKey &&
    facetKey in aspects &&
    (facetKey === DOCUMENT_ASPECT_KEY ||
      normalizeOkfDocType(conceptType) !== shortEntryType)
  ) {
    const resolvedType =
      facetKey === DOCUMENT_ASPECT_KEY
        ? normalizeOkfDocType(conceptType)
        : conceptType;
    aspects[facetKey] = {
      data: {...aspects[facetKey].data, type: resolvedType},
    };
  } else if (
    conceptType &&
    !residueEntryType &&
    extraEntryType &&
    facetKey === DOCUMENT_ASPECT_KEY &&
    !(facetKey in aspects)
  ) {
    aspects[facetKey] = {data: {type: normalizeOkfDocType(conceptType)}};
  }

  const storedType = conceptTypeOf({...entry, aspects});
  const preserveType =
    rawConceptType && rawConceptType !== storedType
      ? rawConceptType
      : undefined;

  const content = appendOkfMetadata(
    bodyContent(concept.body, residue['trailingNewline'] !== false),
    frontmatter,
    preserveType ? {preserveType} : undefined,
  );
  if (content) {
    aspects[OVERVIEW_ASPECT_KEY] = {data: {content, contentType: 'MARKDOWN'}};
  }

  if (Object.keys(aspects).length) {
    entry.aspects = aspects as dataplex.Entry['aspects'];
  }
  return entry;
}
