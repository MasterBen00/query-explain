import { idFactory, isObj, makeNode, num, scalars } from '../node'
import { ParseError, type NodeFlag, type PlanNode } from '../types'

type Obj = Record<string, unknown>

/** Leaf query types that never benefit from scoring (exact / structured matches). */
export const EXACT_QUERY_TYPES = new Set([
  'term',
  'terms',
  'range',
  'exists',
  'ids',
  'geo_distance',
  'geo_bounding_box',
  'geo_shape',
  'geo_polygon',
  'terms_set',
])

/**
 * Rough relative expense of each query type. Elasticsearch doesn't report cost
 * for a request body, so the bars in DSL mode use this heuristic weight.
 */
const WEIGHT: Record<string, number> = {
  match_all: 1,
  ids: 1,
  term: 1,
  terms: 2,
  exists: 2,
  range: 3,
  match: 3,
  match_phrase: 5,
  multi_match: 6,
  prefix: 6,
  fuzzy: 10,
  query_string: 10,
  simple_query_string: 8,
  wildcard: 10,
  regexp: 20,
  script: 30,
  script_score: 25,
  geo_distance: 6,
  geo_shape: 10,
  knn: 15,
  more_like_this: 20,
}
const LEADING_WILDCARD_WEIGHT = 40

const KNOWN_QUERY_TYPES = new Set([
  ...Object.keys(WEIGHT),
  'bool',
  'nested',
  'has_child',
  'has_parent',
  'constant_score',
  'function_score',
  'dis_max',
  'boosting',
  'match_phrase_prefix',
  'match_bool_prefix',
  'combined_fields',
  'intervals',
  'span_term',
  'percolate',
  'geo_bounding_box',
  'geo_polygon',
  'terms_set',
  'rank_feature',
  'distance_feature',
  'pinned',
])

const REQUEST_KEYS = new Set([
  'query',
  'aggs',
  'aggregations',
  'from',
  'size',
  'sort',
  'post_filter',
  '_source',
  'track_total_hits',
  'search_after',
  'collapse',
  'knn',
  'highlight',
  'script_fields',
  'min_score',
  'timeout',
  'suggest',
  'runtime_mappings',
])

export function looksLikeEsDsl(doc: Obj): boolean {
  const keys = Object.keys(doc)
  if (!keys.length) return false
  if (keys.some((k) => k === 'query' || k === 'aggs' || k === 'aggregations')) return true
  if (keys.length === 1 && KNOWN_QUERY_TYPES.has(keys[0])) return true
  return keys.every((k) => REQUEST_KEYS.has(k))
}

interface Ctx {
  nextId: () => string
  /** Whether this subtree contributes to _score. */
  scoring: boolean
}

export function parseEsDsl(input: unknown): { root: PlanNode } {
  if (!isObj(input)) throw new ParseError('Expected a JSON object (an Elasticsearch search request body).')
  let body = input
  // A bare query ({"bool": {...}}) is treated as {"query": {...}}.
  const keys = Object.keys(body)
  if (keys.length === 1 && KNOWN_QUERY_TYPES.has(keys[0])) body = { query: body }

  const nextId = idFactory('e')
  const root = makeNode(nextId(), {
    op: 'Search request',
    kind: 'root',
    details: scalars(body, ['query', 'aggs', 'aggregations', 'post_filter']),
  })
  const from = num(body.from) ?? 0
  const size = num(body.size) ?? 10
  root.label = `from ${from} · size ${size}${body.sort ? ' · sorted' : ''}`
  root.details.from = from
  root.details.size = size

  if (isObj(body.query)) {
    const q = makeNode(nextId(), { op: 'query', kind: 'es-clause', label: 'scored context', flags: ['scoring'] })
    q.children.push(...parseQueryValue(body.query, { nextId, scoring: true }))
    root.children.push(q)
  }
  if (isObj(body.post_filter)) {
    const pf = makeNode(nextId(), { op: 'post_filter', kind: 'es-clause', label: 'filter context', flags: ['non-scoring'] })
    pf.children.push(...parseQueryValue(body.post_filter, { nextId, scoring: false }))
    root.children.push(pf)
  }
  const aggs = body.aggs ?? body.aggregations
  if (isObj(aggs)) {
    const a = makeNode(nextId(), { op: 'aggregations', kind: 'es-clause' })
    a.children.push(...parseAggs(aggs, nextId, 0))
    root.children.push(a)
  }
  if (!root.children.length) throw new ParseError('No "query" or "aggs" found in the request body.')
  return { root }
}

/** A query value can be one {type: body} object, or (in bool clauses) an array of them. */
function parseQueryValue(v: unknown, ctx: Ctx): PlanNode[] {
  if (Array.isArray(v)) return v.flatMap((x) => parseQueryValue(x, ctx))
  if (!isObj(v)) return []
  return Object.entries(v).map(([type, body]) => parseQuery(type, body, ctx))
}

function parseQuery(type: string, body: unknown, ctx: Ctx): PlanNode {
  const { nextId } = ctx
  const b: Obj = isObj(body) ? body : {}
  const node = makeNode(nextId(), {
    op: type,
    kind: 'es-leaf',
    flags: [ctx.scoring ? 'scoring' : 'non-scoring'],
    details: { type, scoring: ctx.scoring, ...scalars(b) },
  })

  switch (type) {
    case 'bool': {
      node.kind = 'es-bool'
      const clauses: [string, boolean][] = [
        ['must', ctx.scoring],
        ['should', ctx.scoring],
        ['filter', false],
        ['must_not', false],
      ]
      for (const [clause, scoring] of clauses) {
        if (b[clause] === undefined) continue
        const kids = parseQueryValue(b[clause], { nextId, scoring })
        if (!kids.length) continue
        const c = makeNode(nextId(), {
          op: clause,
          kind: 'es-clause',
          label: scoring ? 'scored' : 'filter context, cacheable',
          flags: [scoring ? 'scoring' : 'non-scoring'],
          children: kids,
        })
        node.children.push(c)
      }
      if (b.minimum_should_match !== undefined) node.label = `minimum_should_match: ${b.minimum_should_match}`
      break
    }
    case 'nested':
    case 'has_child':
    case 'has_parent': {
      node.kind = 'es-bool'
      node.label = String(b.path ?? b.type ?? b.parent_type ?? '')
      node.children.push(...parseQueryValue(b.query, ctx))
      node.metric = type === 'nested' ? 3 : 15 // join-like overhead
      break
    }
    case 'constant_score':
      node.kind = 'es-bool'
      node.children.push(...parseQueryValue(b.filter, { nextId, scoring: false }))
      break
    case 'function_score':
    case 'script_score': {
      node.kind = 'es-bool'
      node.children.push(...parseQueryValue(b.query, ctx))
      const fns = Array.isArray(b.functions) ? b.functions : []
      const hasScript = type === 'script_score' || isObj(b.script_score) || fns.some((f) => isObj(f) && isObj(f.script_score))
      if (hasScript) {
        node.flags.push('script')
        node.metric = WEIGHT.script_score
        node.label = 'script scoring on every matching doc'
      }
      break
    }
    case 'dis_max':
      node.kind = 'es-bool'
      node.children.push(...parseQueryValue(b.queries, ctx))
      break
    case 'boosting':
      node.kind = 'es-bool'
      node.children.push(...parseQueryValue(b.positive, ctx), ...parseQueryValue(b.negative, ctx))
      break
    default:
      describeLeaf(node, type, body)
  }
  return node
}

/** Fills field/value/label/flags/weight for a leaf query. */
function describeLeaf(node: PlanNode, type: string, body: unknown) {
  const flags: NodeFlag[] = node.flags
  let field: string | undefined
  let value: string | undefined

  if (type === 'query_string' || type === 'simple_query_string') {
    const b = isObj(body) ? body : {}
    value = typeof b.query === 'string' ? b.query : undefined
    field = typeof b.default_field === 'string' ? b.default_field : Array.isArray(b.fields) ? b.fields.join(', ') : undefined
    if (value && /(^|[\s(:])[*?]\w/.test(value) && b.allow_leading_wildcard !== false) flags.push('leading-wildcard')
    if (value && /(^|[\s:(])\/.+\//.test(value)) flags.push('regexp')
  } else if (type === 'script') {
    flags.push('script')
    const s = isObj(body) && isObj(body.script) ? body.script : isObj(body) ? body : {}
    value = typeof s.source === 'string' ? s.source : typeof s.id === 'string' ? `stored: ${s.id}` : undefined
  } else if (type === 'multi_match' || type === 'combined_fields') {
    const b = isObj(body) ? body : {}
    field = Array.isArray(b.fields) ? b.fields.join(', ') : undefined
    value = b.query !== undefined ? String(b.query) : undefined
  } else if (type === 'ids') {
    const b = isObj(body) ? body : {}
    value = Array.isArray(b.values) ? `${b.values.length} ids` : undefined
  } else if (type === 'exists') {
    field = isObj(body) && typeof body.field === 'string' ? body.field : undefined
  } else if (type === 'knn') {
    field = isObj(body) && typeof body.field === 'string' ? body.field : undefined
  } else if (isObj(body)) {
    // {field: value} or {field: {value|query|gte...}}
    const entry = Object.entries(body).find(([k]) => !['boost', '_name', 'rewrite', 'case_insensitive', 'minimum_should_match'].includes(k))
    if (entry) {
      field = entry[0]
      const v = entry[1]
      if (Array.isArray(v)) value = v.length > 5 ? `[${v.slice(0, 5).join(', ')}, … ${v.length} values]` : `[${v.join(', ')}]`
      else if (isObj(v)) {
        const inner = v.value ?? v.query ?? v.wildcard
        if (inner !== undefined) value = String(inner)
        else {
          const range = ['gt', 'gte', 'lt', 'lte'].filter((k) => v[k] !== undefined).map((k) => `${k} ${v[k]}`)
          value = range.length ? range.join(', ') : JSON.stringify(v)
        }
      } else if (v !== null && v !== undefined) value = String(v)
    }
    if (type === 'wildcard' && value && /^[*?]/.test(value)) flags.push('leading-wildcard')
    if (type === 'regexp') {
      flags.push('regexp')
      if (value && /^(\.\*|\.\+|\.)/.test(value)) flags.push('leading-wildcard')
    }
  }

  node.field = field
  node.value = value
  node.label = field && value !== undefined ? `${field}: ${value}` : (field ?? value)
  node.metric = flags.includes('leading-wildcard') ? LEADING_WILDCARD_WEIGHT : (WEIGHT[type] ?? 4)
}

function parseAggs(aggs: Obj, nextId: () => string, depth: number): PlanNode[] {
  const out: PlanNode[] = []
  for (const [name, def] of Object.entries(aggs)) {
    if (!isObj(def)) continue
    const typeKey = Object.keys(def).find((k) => !['aggs', 'aggregations', 'meta'].includes(k))
    const body = typeKey && isObj(def[typeKey]) ? (def[typeKey] as Obj) : {}
    const node = makeNode(nextId(), {
      op: `${typeKey ?? 'agg'} agg`,
      kind: 'es-agg',
      label: `"${name}"${typeof body.field === 'string' ? ` on ${body.field}` : ''}`,
      field: typeof body.field === 'string' ? body.field : undefined,
      details: { name, type: typeKey, depth, ...scalars(body) },
    })
    const size = num(body.size)
    if (size !== undefined) node.label += ` · size ${size}`
    if (isObj(body.script) || typeof body.script === 'string') node.flags.push('script')
    node.metric = typeKey === 'terms' ? 4 + Math.min(40, (size ?? 10) / 100) : typeKey === 'cardinality' ? 6 : 3
    if (node.flags.includes('script')) node.metric += WEIGHT.script
    if (typeKey === 'filter' && isObj(def.filter)) node.children.push(...parseQueryValue(def.filter, { nextId, scoring: false }))
    if (typeKey === 'filters' && isObj(body.filters)) {
      for (const [, q] of Object.entries(body.filters)) node.children.push(...parseQueryValue(q, { nextId, scoring: false }))
    }
    const sub = def.aggs ?? def.aggregations
    if (isObj(sub)) node.children.push(...parseAggs(sub, nextId, depth + 1))
    out.push(node)
  }
  return out
}
