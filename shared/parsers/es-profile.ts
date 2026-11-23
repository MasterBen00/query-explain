import { idFactory, isObj, makeNode, num, scalars } from '../node'
import { ParseError, type NodeFlag, type PlanNode } from '../types'

type Obj = Record<string, unknown>

export function looksLikeEsProfile(doc: Obj): boolean {
  const p = doc.profile
  return isObj(p) && Array.isArray(p.shards)
}

const ms = (nanos: unknown) => {
  const n = num(nanos)
  return n === undefined ? undefined : n / 1e6
}

/**
 * Parses a search response that was run with `"profile": true`:
 * shards → searches → query tree / rewrite / collectors, plus the aggregations profile.
 */
export function parseEsProfile(input: unknown): { root: PlanNode } {
  if (!isObj(input) || !looksLikeEsProfile(input)) {
    throw new ParseError('Expected a search response with "profile": { "shards": [...] }.')
  }
  const shards = (input.profile as Obj).shards as unknown[]
  const nextId = idFactory('p')
  const root = makeNode(nextId(), {
    op: 'Profile',
    kind: 'root',
    label: `${shards.length} shard${shards.length === 1 ? '' : 's'}${input.took !== undefined ? ` · took ${input.took} ms` : ''}`,
    details: scalars(input, ['profile', 'hits', 'aggregations']),
  })

  for (const s of shards) {
    if (!isObj(s)) continue
    const shard = makeNode(nextId(), {
      op: 'Shard',
      kind: 'es-shard',
      label: typeof s.id === 'string' ? s.id : undefined,
      details: scalars(s),
    })
    const searches = Array.isArray(s.searches) ? s.searches : []
    searches.forEach((search, i) => {
      if (!isObj(search)) return
      const sn = makeNode(nextId(), { op: searches.length > 1 ? `Search #${i + 1}` : 'Search', kind: 'es-clause' })
      const queries = Array.isArray(search.query) ? search.query : []
      for (const q of queries) if (isObj(q)) sn.children.push(queryNode(q, nextId))
      const rewrite = ms(search.rewrite_time)
      if (rewrite) {
        sn.children.push(makeNode(nextId(), { op: 'Rewrite', kind: 'other', timeMs: rewrite, metric: rewrite, details: { rewrite_time: search.rewrite_time } }))
      }
      const collectors = Array.isArray(search.collector) ? search.collector : []
      for (const c of collectors) if (isObj(c)) sn.children.push(collectorNode(c, nextId))
      shard.children.push(sn)
    })
    const aggs = Array.isArray(s.aggregations) ? s.aggregations : []
    if (aggs.length) {
      const an = makeNode(nextId(), { op: 'Aggregations', kind: 'es-clause' })
      for (const a of aggs) if (isObj(a)) an.children.push(aggNode(a, nextId))
      shard.children.push(an)
    }
    if (isObj(s.fetch)) {
      const f = s.fetch
      const t = ms(f.time_in_nanos)
      const fn = makeNode(nextId(), { op: 'Fetch', kind: 'other', label: typeof f.description === 'string' ? f.description : undefined, timeMs: t, metric: t ?? 0, details: scalars(f) })
      const kids = Array.isArray(f.children) ? f.children : []
      for (const k of kids) {
        if (!isObj(k)) continue
        const kt = ms(k.time_in_nanos)
        fn.children.push(makeNode(nextId(), { op: String(k.type ?? 'fetch phase'), kind: 'other', label: typeof k.description === 'string' ? k.description : undefined, timeMs: kt, metric: kt ?? 0, details: scalars(k) }))
      }
      shard.children.push(fn)
    }
    root.children.push(shard)
  }
  if (!root.children.length) throw new ParseError('The profile has no shards.')
  return { root }
}

function queryFlags(type: string, description: string): NodeFlag[] {
  const flags: NodeFlag[] = []
  if (/Boolean|Disjunction/i.test(type)) return flags // compound: its children carry the flags
  // Leading wildcard: "message:*timeout*", "message:?abc", also inside AutomatonQuery descriptions.
  if (/(^|[\s(+])[\w.]+:[*?]/.test(description) || (/Wildcard|Automaton/i.test(type) && /^[*?]/.test(description))) {
    flags.push('leading-wildcard')
  }
  if (/Regexp/i.test(type) || /:\/.+\//.test(description)) flags.push('regexp')
  if (/Script/i.test(type)) flags.push('script')
  return flags
}

function queryNode(q: Obj, nextId: () => string): PlanNode {
  const type = String(q.type ?? 'Query')
  const description = typeof q.description === 'string' ? q.description : ''
  const t = ms(q.time_in_nanos)
  const node = makeNode(nextId(), {
    op: type,
    kind: /Boolean|Disjunction/i.test(type) ? 'es-bool' : 'es-leaf',
    label: description,
    timeMs: t,
    metric: t ?? 0,
    flags: queryFlags(type, description),
    details: { type, description, time_in_nanos: q.time_in_nanos, breakdown: q.breakdown },
  })
  const kids = Array.isArray(q.children) ? q.children : []
  for (const k of kids) if (isObj(k)) node.children.push(queryNode(k, nextId))
  return node
}

function collectorNode(c: Obj, nextId: () => string): PlanNode {
  const t = ms(c.time_in_nanos)
  const node = makeNode(nextId(), {
    op: String(c.name ?? 'Collector'),
    kind: 'es-collector',
    label: typeof c.reason === 'string' ? c.reason : undefined,
    timeMs: t,
    metric: t ?? 0,
    details: scalars(c),
  })
  const kids = Array.isArray(c.children) ? c.children : []
  for (const k of kids) if (isObj(k)) node.children.push(collectorNode(k, nextId))
  return node
}

function aggNode(a: Obj, nextId: () => string): PlanNode {
  const t = ms(a.time_in_nanos)
  const type = String(a.type ?? 'Aggregator')
  const node = makeNode(nextId(), {
    op: type,
    kind: 'es-agg',
    label: typeof a.description === 'string' ? a.description : undefined,
    timeMs: t,
    metric: t ?? 0,
    details: { type, description: a.description, time_in_nanos: a.time_in_nanos, breakdown: a.breakdown, debug: a.debug },
  })
  if (/Script/i.test(type)) node.flags.push('script')
  const kids = Array.isArray(a.children) ? a.children : []
  for (const k of kids) if (isObj(k)) node.children.push(aggNode(k, nextId))
  return node
}
