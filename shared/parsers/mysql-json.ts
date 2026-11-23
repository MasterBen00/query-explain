import { idFactory, isObj, makeNode, num, scalars } from '../node'
import { ParseError, type NodeFlag, type NodeKind, type PlanNode } from '../types'
import { classifyOp } from './mysql-tree'

type Obj = Record<string, unknown>

/** Container keys whose value is an operation that wraps more plan. */
const OPERATIONS: Record<string, { op: string; kind: NodeKind }> = {
  ordering_operation: { op: 'ORDER BY', kind: 'sort' },
  grouping_operation: { op: 'GROUP BY', kind: 'group' },
  duplicates_removal: { op: 'DISTINCT', kind: 'temp' },
  windowing: { op: 'Window functions', kind: 'other' },
  buffer_result: { op: 'Buffer result', kind: 'temp' },
  union_result: { op: 'UNION result', kind: 'union' },
}

/** Keys holding arrays of subqueries. */
const SUBQUERY_LISTS = [
  'attached_subqueries',
  'optimized_away_subqueries',
  'select_list_subqueries',
  'having_subqueries',
  'order_by_subqueries',
  'group_by_subqueries',
  'update_value_subqueries',
]

const ACCESS_KIND: Record<string, NodeKind> = {
  ALL: 'full-scan',
  index: 'index-scan',
  range: 'index-lookup',
  ref: 'index-lookup',
  eq_ref: 'index-lookup',
  const: 'index-lookup',
  system: 'index-lookup',
  ref_or_null: 'index-lookup',
  index_merge: 'index-lookup',
  unique_subquery: 'index-lookup',
  index_subquery: 'index-lookup',
  fulltext: 'index-lookup',
}

/** Parses EXPLAIN FORMAT=JSON (classic v1 `query_block` shape, and the MySQL 8.3+ v2 iterator shape). */
export function parseMysqlJson(input: unknown): { root: PlanNode; analyzed: boolean } {
  let doc = input
  // The \G / tabular CLI sometimes wraps the JSON under an "EXPLAIN" key.
  if (isObj(doc) && isObj(doc.EXPLAIN)) doc = doc.EXPLAIN
  if (Array.isArray(doc) && doc.length === 1) doc = doc[0]
  if (!isObj(doc)) throw new ParseError('Expected a JSON object with a "query_block" (EXPLAIN FORMAT=JSON).')

  const nextId = idFactory('j')
  if (isObj(doc.query_block)) {
    const root = parseQueryBlock(doc.query_block, nextId, false)
    return { root, analyzed: false }
  }
  if (typeof doc.operation === 'string') {
    let analyzed = false
    const root = parseV2(doc, nextId, () => (analyzed = true))
    return { root, analyzed }
  }
  throw new ParseError('No "query_block" (or v2 "operation") found in the JSON.')
}

/* ------------------------------------------------------------------ v1 -- */

function parseQueryBlock(qb: Obj, nextId: () => string, dependent: boolean, cacheable?: boolean): PlanNode {
  const selectId = qb.select_id
  const node = makeNode(nextId(), {
    op: selectId !== undefined ? `Select #${selectId}` : 'Query block',
    kind: 'select',
    details: scalars(qb),
  })
  const cost = num((qb.cost_info as Obj | undefined)?.query_cost)
  if (cost !== undefined) {
    node.cost = cost
    node.metric = cost
  }
  if (dependent) {
    node.flags.push('dependent')
    node.label = cacheable === false ? 'dependent subquery, not cacheable' : 'dependent subquery'
  }
  if (typeof qb.message === 'string') node.label = qb.message
  node.children = parseBody(qb, nextId)
  return node
}

/** Children of a query block / operation object. */
function parseBody(obj: Obj, nextId: () => string): PlanNode[] {
  const out: PlanNode[] = []
  for (const [key, val] of Object.entries(obj)) {
    if (key in OPERATIONS && isObj(val)) out.push(parseOperation(key, val, nextId))
    else if (key === 'nested_loop' && Array.isArray(val)) out.push(parseNestedLoop(val, nextId))
    else if (key === 'table' && isObj(val)) out.push(parseTable(val, nextId))
    else if (key === 'query_block' && isObj(val)) out.push(parseQueryBlock(val, nextId, false))
    else if (key === 'query_specifications' && Array.isArray(val)) {
      for (const spec of val) if (isObj(spec) && isObj(spec.query_block)) out.push(parseQueryBlock(spec.query_block, nextId, spec.dependent === true, spec.cacheable as boolean | undefined))
    } else if (SUBQUERY_LISTS.includes(key) && Array.isArray(val)) {
      for (const sq of val) {
        if (isObj(sq) && isObj(sq.query_block)) {
          const child = parseQueryBlock(sq.query_block, nextId, sq.dependent === true, sq.cacheable as boolean | undefined)
          child.details = { ...child.details, subquery_kind: key, dependent: sq.dependent, cacheable: sq.cacheable }
          out.push(child)
        }
      }
    }
  }
  return out
}

function parseOperation(key: string, val: Obj, nextId: () => string): PlanNode {
  const meta = OPERATIONS[key]
  const node = makeNode(nextId(), { op: meta.op, kind: meta.kind, details: { operation: key, ...scalars(val) } })
  if (val.using_filesort === true) node.flags.push('filesort')
  if (val.using_temporary_table === true) node.flags.push('temporary')
  if (node.flags.includes('filesort') && node.flags.includes('temporary')) node.label = 'Using temporary; Using filesort'
  else if (node.flags.includes('filesort')) node.label = 'Using filesort'
  else if (node.flags.includes('temporary')) node.label = 'Using temporary'
  const sortCost = num((val.cost_info as Obj | undefined)?.sort_cost)
  if (sortCost !== undefined) node.cost = sortCost
  node.children = parseBody(val, nextId)
  return node
}

function parseNestedLoop(items: unknown[], nextId: () => string): PlanNode {
  const node = makeNode(nextId(), { op: 'Nested loop', kind: 'join' })
  for (const it of items) if (isObj(it)) node.children.push(...parseBody(it, nextId))
  node.label = node.children.map((c) => c.table).filter(Boolean).join(' ⋈ ')
  return node
}

function parseTable(t: Obj, nextId: () => string): PlanNode {
  const access = typeof t.access_type === 'string' ? t.access_type : undefined
  const ci = (t.cost_info ?? {}) as Obj
  const read = num(ci.read_cost)
  const evalc = num(ci.eval_cost)
  const flags: NodeFlag[] = []
  if (t.using_index === true) flags.push('using-index')
  if (t.using_join_buffer) flags.push('join-buffer')
  if (t.using_filesort === true) flags.push('filesort')
  if (t.using_temporary_table === true) flags.push('temporary')
  if (access === 'eq_ref' || access === 'const' || access === 'system') flags.push('single-row')

  const node = makeNode(nextId(), {
    op: access ? `${access === 'ALL' ? 'Full table scan' : access === 'index' ? 'Full index scan' : `Access: ${access}`}` : 'Table',
    kind: (access && ACCESS_KIND[access]) || 'other',
    table: typeof t.table_name === 'string' ? t.table_name : undefined,
    index: typeof t.key === 'string' ? t.key : undefined,
    accessType: access,
    possibleKeys: Array.isArray(t.possible_keys) ? t.possible_keys.map(String) : undefined,
    rows: num(t.rows_examined_per_scan ?? t.rows),
    rowsOut: num(t.rows_produced_per_join),
    flags,
    details: scalars(t),
  })
  if (typeof t.attached_condition === 'string') node.label = t.attached_condition
  const own = read !== undefined || evalc !== undefined ? (read ?? 0) + (evalc ?? 0) : num(ci.prefix_cost)
  if (own !== undefined) {
    node.cost = own
    node.metric = own
  }
  if (isObj(t.materialized_from_subquery)) {
    const m = t.materialized_from_subquery
    const inner = isObj(m.query_block) ? parseQueryBlock(m.query_block, nextId, m.dependent === true, m.cacheable as boolean | undefined) : null
    if (inner) {
      inner.label = `materialized as ${node.table ?? 'derived table'}`
      node.children.push(inner)
    }
    node.flags.push('temporary')
  }
  for (const key of SUBQUERY_LISTS) {
    const list = t[key]
    if (Array.isArray(list)) {
      for (const sq of list) {
        if (isObj(sq) && isObj(sq.query_block)) {
          const child = parseQueryBlock(sq.query_block, nextId, sq.dependent === true, sq.cacheable as boolean | undefined)
          child.details = { ...child.details, subquery_kind: key, dependent: sq.dependent, cacheable: sq.cacheable }
          node.children.push(child)
        }
      }
    }
  }
  return node
}

/* ------------------------------------------------------------------ v2 -- */

function parseV2(o: Obj, nextId: () => string, markAnalyzed: () => void): PlanNode {
  const op = String(o.operation)
  const c = classifyOp(op)
  const node = makeNode(nextId(), {
    op,
    kind: c.kind,
    flags: c.flags,
    table: typeof o.table_name === 'string' ? o.table_name : c.table,
    index: typeof o.index_name === 'string' ? o.index_name : c.index,
    accessType: c.accessType,
    rows: num(o.estimated_rows),
    cost: num(o.estimated_total_cost),
    details: scalars(o),
  })
  if (o.dependent === true) node.flags.push('dependent')
  const actualRows = num(o.actual_rows)
  if (actualRows !== undefined) {
    markAnalyzed()
    node.actualRows = actualRows
    node.loops = num(o.actual_loops) ?? 1
    node.timeMs = num(o.actual_last_row_ms)
  }
  node.metric = node.timeMs !== undefined ? node.timeMs * (node.loops ?? 1) : (node.cost ?? 0)
  node.rowsOut = node.actualRows !== undefined ? node.actualRows * (node.loops ?? 1) : node.rows
  const inputs = Array.isArray(o.inputs) ? o.inputs : []
  for (const i of inputs) if (isObj(i)) node.children.push(parseV2(i, nextId, markAnalyzed))
  return node
}
