import { idFactory, makeNode, num } from '../node'
import { ParseError, type NodeFlag, type NodeKind, type PlanNode } from '../types'

/** Strips the box the mysql CLI draws around a single-column result (`| EXPLAIN |`). */
export function stripCliBox(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  for (const raw of lines) {
    if (/^\s*\+[-+]+\+\s*$/.test(raw)) continue // +-----+ borders
    if (/^\s*\|\s*EXPLAIN\s*\|\s*$/i.test(raw)) continue // header cell
    if (/^\s*\d+ rows? in set/i.test(raw)) continue
    if (/^\s*\*+\s*\d+\. row\s*\*+\s*$/.test(raw)) continue // \G separator
    let line = raw.replace(/^\|\s/, '').replace(/\s*\|\s*$/, '')
    line = line.replace(/^\s*EXPLAIN:\s*/, '') // \G output: "EXPLAIN: -> ..."
    out.push(line)
  }
  return out.join('\n')
}

/** Classifies an iterator description from EXPLAIN ANALYZE / FORMAT=TREE (and JSON v2 "operation"). */
export function classifyOp(op: string): { kind: NodeKind; flags: NodeFlag[]; table?: string; index?: string; accessType?: string } {
  const flags: NodeFlag[] = []
  let kind: NodeKind = 'other'
  let accessType: string | undefined
  const o = op.trim()

  if (/^Table scan on/i.test(o)) {
    kind = 'full-scan'
    accessType = 'ALL'
  } else if (/^(Covering )?Index scan on/i.test(o)) {
    kind = 'index-scan'
    accessType = 'index'
  } else if (/^Single-row (covering )?index lookup|^Constant row|^Rows fetched before execution|^Zero rows/i.test(o)) {
    kind = 'index-lookup'
    accessType = /^Single-row/i.test(o) ? 'eq_ref' : 'const'
    flags.push('single-row')
  } else if (/index (lookup|range scan|skip scan)|^Index range|^Full-text index search|^Multi-range index|^Intersect rows|^Sort-deduplicate|^Index merge|ref_or_null/i.test(o)) {
    kind = 'index-lookup'
    accessType = /range/i.test(o) ? 'range' : 'ref'
  } else if (/join|semijoin|antijoin/i.test(o)) {
    kind = 'join'
    if (/hash/i.test(o)) flags.push('join-buffer')
  } else if (/^Sort\b|^Sort row IDs|^Deduplicate/i.test(o)) {
    kind = 'sort'
    flags.push('filesort')
  } else if (/temporary table|^Temporary table/i.test(o)) {
    kind = 'temp'
    flags.push('temporary')
  } else if (/^(Group aggregate|Aggregate|Stream aggregate)/i.test(o)) {
    kind = 'group'
  } else if (/^Filter:/i.test(o)) {
    kind = 'filter'
  } else if (/^Select #\d+|subquery|^Materialize|^Window/i.test(o)) {
    kind = 'subquery'
    if (/^Materialize/i.test(o)) flags.push('temporary')
  } else if (/^Limit/i.test(o)) {
    kind = 'limit'
  } else if (/^Union/i.test(o)) {
    kind = 'union'
  }
  if (/dependent/i.test(o)) flags.push('dependent')
  if (/^Covering/i.test(o)) flags.push('using-index')

  let table: string | undefined
  let index: string | undefined
  if (kind === 'full-scan' || kind === 'index-scan' || kind === 'index-lookup') {
    const m = o.match(/ on `?([\w$#<>]+)`?(?: using `?([\w$]+)`?)?/i)
    if (m) {
      table = m[1]
      index = m[2]
    }
  }
  return { kind, flags, table, index, accessType }
}

const COST_RE = /\(cost=([\d.e+]+)(?:\.\.([\d.e+]+))?\s+rows=([\d.e+]+)\)/i
const ACTUAL_RE = /\(actual time=([\d.e+]+)\.\.([\d.e+]+)\s+rows=([\d.e+]+)\s+loops=(\d+)\)/i
const ACTUAL_NO_TIME_RE = /\(actual rows=([\d.e+]+)\s+loops=(\d+)\)/i

interface Line {
  indent: number
  text: string
}

/**
 * Parses MySQL 8 EXPLAIN ANALYZE / EXPLAIN FORMAT=TREE output:
 *
 *   -> Nested loop inner join  (cost=1.43 rows=2) (actual time=0.05..0.06 rows=2 loops=1)
 *       -> Table scan on c  (cost=0.45 rows=2) (actual time=0.03..0.03 rows=2 loops=1)
 */
export function parseMysqlTree(input: string): { root: PlanNode; analyzed: boolean } {
  const text = stripCliBox(input)
  const lines: Line[] = []
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue
    const m = raw.match(/^(\s*)->\s?(.*)$/)
    if (m) lines.push({ indent: m[1].length, text: m[2].trim() })
    else if (lines.length) lines[lines.length - 1].text += ' ' + raw.trim() // wrapped continuation
  }
  if (!lines.length) throw new ParseError('No "->" plan lines found. Paste the output of EXPLAIN ANALYZE or EXPLAIN FORMAT=TREE.')

  const nextId = idFactory('t')
  let analyzed = false
  const nodes = lines.map((l) => {
    const n = lineToNode(l.text, nextId())
    if (n.actualRows !== undefined) analyzed = true
    return { indent: l.indent, node: n }
  })

  // Build the tree from indentation (a stack of open ancestors).
  const roots: PlanNode[] = []
  const stack: { indent: number; node: PlanNode }[] = []
  for (const item of nodes) {
    while (stack.length && stack[stack.length - 1].indent >= item.indent) stack.pop()
    if (stack.length) stack[stack.length - 1].node.children.push(item.node)
    else roots.push(item.node)
    stack.push(item)
  }

  let root: PlanNode
  if (roots.length === 1) root = roots[0]
  else {
    root = makeNode(nextId(), { op: 'Query', kind: 'root', children: roots })
  }

  // Metric: total actual time (last-row time × loops) when analyzed, else cost.
  const setMetric = (n: PlanNode) => {
    n.children.forEach(setMetric)
    if (analyzed) n.metric = n.timeMs !== undefined ? n.timeMs * (n.loops ?? 1) : 0
    else n.metric = n.cost ?? 0
    // Rows this step hands upward (used by the nested-loop rule).
    n.rowsOut = n.actualRows !== undefined ? n.actualRows * (n.loops ?? 1) : n.rows
  }
  setMetric(root)
  return { root, analyzed }
}

function lineToNode(text: string, id: string): PlanNode {
  const cut = text.search(/\s*\((cost=|actual |never executed)/i)
  const op = (cut >= 0 ? text.slice(0, cut) : text).trim()
  const c = classifyOp(op)
  const node = makeNode(id, { op, kind: c.kind, flags: c.flags, table: c.table, index: c.index, accessType: c.accessType })
  node.details = { line: text }

  const cost = text.match(COST_RE)
  if (cost) {
    node.cost = num(cost[2] ?? cost[1])
    node.rows = num(cost[3])
    node.details.estimated_cost = node.cost
    node.details.estimated_rows = node.rows
  }
  const act = text.match(ACTUAL_RE)
  if (act) {
    node.timeMs = num(act[2])
    node.actualRows = num(act[3])
    node.loops = num(act[4])
    Object.assign(node.details, {
      actual_first_row_ms: num(act[1]),
      actual_last_row_ms: node.timeMs,
      actual_rows: node.actualRows,
      loops: node.loops,
    })
  } else {
    const a2 = text.match(ACTUAL_NO_TIME_RE)
    if (a2) {
      node.actualRows = num(a2[1])
      node.loops = num(a2[2])
      Object.assign(node.details, { actual_rows: node.actualRows, loops: node.loops })
    }
  }
  if (/never executed/i.test(text)) {
    node.details.never_executed = true
    node.actualRows = 0
    node.loops = 0
    node.timeMs = 0
  }
  // Short label: the condition / sort key after the colon, when present.
  const colon = op.indexOf(': ')
  if (colon > 0 && c.kind !== 'full-scan' && c.kind !== 'index-lookup') {
    node.label = op.slice(colon + 2)
    node.op = op.slice(0, colon)
  }
  return node
}
