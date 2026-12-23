import { idFactory, isObj, makeNode, num, scalars, walk } from '../node'
import { ParseError, type NodeKind, type PlanNode } from '../types'

/** One plan node before it becomes a PlanNode. `props` uses the key names from FORMAT JSON for both formats. */
interface Raw {
  op: string
  table?: string
  index?: string
  /** "SubPlan 1", "InitPlan 1", "CTE recent": how this node hangs off its parent. */
  role?: string
  cost?: number
  rows?: number
  timeMs?: number
  actualRows?: number
  loops?: number
  props: Record<string, unknown>
  children: Raw[]
}

const TEXT_ESTIMATE = /\(cost=([\d.]+)\.\.([\d.]+) rows=([\d.]+) width=\d+\)/
const TEXT_ACTUAL = /\(actual (?:time=([\d.]+)\.\.([\d.]+) )?rows=([\d.]+) loops=(\d+)\)/
const NODE_STATS = /\s*\((?:cost=|actual |never executed)/
const NODE_NAME =
  /^\s*(?:->\s+)?(?:Parallel )?(?:Seq Scan on |Index (?:Only )?Scan (?:Backward )?using |Bitmap (?:Heap|Index) Scan on |Hash (?:\w+ )*Join\b|Merge (?:\w+ )*Join\b|(?:Partial |Finalize )?(?:Hash|Group)Aggregate\b|Gather\b)/

/** PostgreSQL text plans also use "->" lines, so this runs before the MySQL tree check. */
export function looksLikePgText(text: string): boolean {
  return TEXT_ESTIMATE.test(text) || text.split('\n').some((line) => NODE_NAME.test(line.replace(/^["|]\s*/, '')))
}

export function looksLikePgJson(o: Record<string, unknown>): boolean {
  return isObj(o.Plan) && typeof o.Plan['Node Type'] === 'string'
}

/* ---------------------------------------------------------------- text -- */

/** Removes what psql and GUI clients put around a plan. */
function planLines(input: string): string[] {
  let lines = input.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n').filter((l) => l.trim())
  if (lines.length && lines.every((l) => /^\s*".*"\s*$/.test(l) || /^\s*"?QUERY PLAN"?\s*$/.test(l))) {
    lines = lines.map((l) => l.trim().replace(/^"|"$/g, '').replace(/""/g, '"'))
  }
  lines = lines
    .map((l) => l.replace(/^\s*\|(.*)\|\s*$/, '$1').trimEnd())
    .filter((l) => l.trim() && !/^\s*(QUERY PLAN|[-+]{3,}|\(\d+ rows?\)|Time: [\d.]+ ms.*)\s*$/.test(l))
  // Skip a pasted query or log prefix above the plan.
  const withStats = lines.findIndex((l) => NODE_STATS.test(l))
  const start = withStats >= 0 ? withStats : lines.findIndex((l) => NODE_NAME.test(l))
  return start < 0 ? [] : lines.slice(start)
}

const NAME = String.raw`(?:"(?:[^"]|"")*"|[^\s".]+)`
const unquote = (s: string) => (s.startsWith('"') ? s.slice(1, -1).replace(/""/g, '"') : s)
const SCAN_RE = new RegExp(String.raw`^(.*?)(?: using (${NAME}))? on ((?:${NAME}\.)*)(${NAME})(?: (${NAME}))?$`)

function textNode(text: string): Raw {
  const cut = text.search(NODE_STATS)
  const name = (cut >= 0 ? text.slice(0, cut) : text).trim()
  const raw: Raw = { op: name, props: { line: text }, children: [] }
  const m = /Scan|^(Insert|Update|Delete|Merge) on/.test(name) ? name.match(SCAN_RE) : null
  if (m) {
    raw.op = m[1]
    const target = unquote(m[4])
    if (/Bitmap Index Scan$/.test(m[1])) raw.index = target
    else {
      raw.table = target
      if (m[2]) raw.index = unquote(m[2])
      if (m[3]) raw.props.Schema = unquote(m[3].slice(0, -1))
      if (m[5]) raw.props.Alias = unquote(m[5])
    }
  }
  const est = text.match(TEXT_ESTIMATE)
  if (est) {
    raw.cost = num(est[2])
    raw.rows = num(est[3])
    raw.props['Startup Cost'] = num(est[1])
  }
  const act = text.match(TEXT_ACTUAL)
  if (act) {
    raw.timeMs = num(act[2])
    raw.actualRows = num(act[3])
    raw.loops = num(act[4])
  } else if (/\(never executed\)/.test(text)) {
    raw.actualRows = raw.loops = raw.timeMs = 0
  }
  return raw
}

const NUMERIC_PROP = /^(Rows Removed by .*|Heap Fetches|Workers (Planned|Launched))$/
/** Lines that hold several "Key: value" pairs. Conditions are never split: they can contain any text. */
const MULTI_PROP = /^(Sort Method|Buckets|Batches|Planned Partitions|Heap Blocks|Hits|Worker \d+)$/

function addSortSpill(props: Record<string, unknown>, kb: number) {
  const before = props['Sort Space Type'] === 'Disk' ? Number(props['Sort Space Used']) : 0
  props['Sort Space Type'] = 'Disk'
  props['Sort Space Used'] = before + kb
}

function addTextProp(raw: Raw, line: string) {
  const m = line.match(/^([A-Z][\w ()/-]*?):\s*(.*)$/)
  if (!m) return
  const [, key, value] = m
  if (!MULTI_PROP.test(key)) {
    raw.props[key] = NUMERIC_PROP.test(key) ? (num(value) ?? value) : value
    return
  }
  raw.props[key] = value
  for (const pair of line.split(/\s{2,}/)) {
    const [k, v = ''] = pair.split(/:\s*/)
    const n = parseInt(v, 10)
    if (k === 'Disk') addSortSpill(raw.props, n)
    else if (k === 'Batches') raw.props[raw.op.endsWith('Hash') ? 'Hash Batches' : 'HashAgg Batches'] = n
    else if (k === 'Disk Usage') raw.props['Disk Usage'] = n
    else if (k === 'Heap Blocks') {
      raw.props['Lossy Heap Blocks'] = num(v.match(/lossy=(\d+)/)?.[1]) ?? 0
      raw.props['Exact Heap Blocks'] = num(v.match(/exact=(\d+)/)?.[1]) ?? 0
    }
  }
}

function readText(input: string): Raw {
  const lines = planLines(input)
  if (!lines.length) throw new ParseError('No PostgreSQL plan found. Paste the whole output of EXPLAIN or EXPLAIN (ANALYZE, BUFFERS), including the first line.')
  const indentOf = (l: string) => l.length - l.trimStart().length
  const rootIndent = indentOf(lines[0])
  const root = textNode(lines[0].trim().replace(/^->\s*/, ''))
  const stack: { indent: number; raw: Raw }[] = [{ indent: rootIndent, raw: root }]
  let role: string | undefined
  let footer = false

  for (const line of lines.slice(1)) {
    const indent = indentOf(line)
    const text = line.trim()
    const arrow = text.match(/^->\s*(.*)$/)
    if (arrow) {
      while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop()
      const raw = textNode(arrow[1])
      raw.role = role
      role = undefined
      stack[stack.length - 1].raw.children.push(raw)
      stack.push({ indent, raw })
      continue
    }
    // Planning, JIT and timing lines at the end describe the whole query.
    if (/^(Planning( Time)?|Execution Time|Total runtime|JIT|Settings|Query Identifier|Trigger .*):/.test(text) && indent <= rootIndent + 1) footer = true
    if (footer) {
      const total = text.match(/^Timing: .*\bTotal ([\d.]+) ms/)
      if (total) root.props['JIT Time'] = num(total[1])
      const time = text.match(/^(Planning Time|Execution Time|Total runtime): ([\d.]+) ms/)
      if (time) root.props[time[1] === 'Total runtime' ? 'Execution Time' : time[1]] = num(time[2])
      continue
    }
    const label = text.match(/^((?:InitPlan|SubPlan|CTE) [^:]+)$/)
    if (label) {
      role = label[1]
      continue
    }
    const owner = [...stack].reverse().find((s) => s.indent < indent) ?? stack[0]
    addTextProp(owner.raw, text)
  }
  return root
}

/* ---------------------------------------------------------------- JSON -- */

function jsonOp(p: Record<string, unknown>): string {
  let op = String(p['Node Type'] ?? 'Unknown')
  const strategy = String(p.Strategy ?? '')
  if (op === 'Aggregate') {
    op = ({ Hashed: 'HashAggregate', Sorted: 'GroupAggregate', Mixed: 'MixedAggregate' } as Record<string, string>)[strategy] ?? op
    if (p['Partial Mode'] === 'Partial' || p['Partial Mode'] === 'Finalize') op = `${p['Partial Mode']} ${op}`
  } else if (op === 'ModifyTable' && p.Operation) op = String(p.Operation)
  else if (op === 'SetOp') op = `${strategy === 'Hashed' ? 'HashSetOp' : 'SetOp'} ${p.Command ?? ''}`.trim()
  const join = String(p['Join Type'] ?? 'Inner')
  if (join !== 'Inner') {
    if (op === 'Nested Loop') op = `Nested Loop ${join} Join`
    else op = op.replace(/^(Hash|Merge) Join$/, `$1 ${join} Join`)
  }
  if (p['Scan Direction'] === 'Backward') op += ' Backward'
  return p['Parallel Aware'] === true ? `Parallel ${op}` : op
}

function jsonNode(p: Record<string, unknown>): Raw {
  const name = (k: string) => (typeof p[k] === 'string' ? (p[k] as string) : undefined)
  const raw: Raw = {
    op: jsonOp(p),
    table: name('Relation Name') ?? name('CTE Name') ?? name('Function Name'),
    index: name('Index Name'),
    role: name('Subplan Name'),
    cost: num(p['Total Cost']),
    rows: num(p['Plan Rows']),
    timeMs: num(p['Actual Total Time']),
    actualRows: num(p['Actual Rows']),
    loops: num(p['Actual Loops']),
    props: scalars(p, ['Plans']),
    children: Array.isArray(p.Plans) ? p.Plans.filter(isObj).map(jsonNode) : [],
  }
  for (const w of Array.isArray(p.Workers) ? p.Workers.filter(isObj) : []) {
    if (w['Sort Space Type'] === 'Disk') addSortSpill(raw.props, num(w['Sort Space Used']) ?? 0)
  }
  return raw
}

function readJson(doc: unknown): Raw {
  const o = Array.isArray(doc) ? doc[0] : doc
  if (!isObj(o) || !looksLikePgJson(o)) throw new ParseError('No "Plan" found. Paste the output of EXPLAIN (FORMAT JSON) from PostgreSQL.')
  const root = jsonNode(o.Plan as Record<string, unknown>)
  for (const k of ['Planning Time', 'Execution Time']) if (num(o[k]) !== undefined) root.props[k] = num(o[k])
  const jit = isObj(o.JIT) && isObj(o.JIT.Timing) ? o.JIT.Timing.Total : undefined
  const jitMs = num(isObj(jit) ? jit.Total : jit)
  if (jitMs !== undefined) root.props['JIT Time'] = jitMs
  return root
}

/* -------------------------------------------------------------- shared -- */

function kindOf(raw: Raw): NodeKind {
  const op = raw.op.replace(/^Parallel /, '')
  if (/^(Seq|Sample) Scan/.test(op)) return 'full-scan'
  // Without an Index Cond the whole index is walked, usually for its order.
  if (/^Index (Only )?Scan/.test(op)) return raw.props['Index Cond'] ? 'index-lookup' : 'index-scan'
  if (/^(Bitmap (Heap|Index)|Tid( Range)?) Scan/.test(op)) return 'index-lookup'
  if (/^Nested Loop|Join$/.test(op)) return 'join'
  if (/Sort$/.test(op)) return 'sort'
  if (/Aggregate$|^(Group|Unique|WindowAgg)$/.test(op)) return 'group'
  if (/^(Hash|Materialize|Memoize)$/.test(op)) return 'temp'
  if (/^(CTE|Subquery|WorkTable) Scan/.test(op)) return 'subquery'
  if (/^(Append|Merge Append|Recursive Union)$|SetOp/.test(op)) return 'union'
  return op === 'Limit' ? 'limit' : 'other'
}

const LABEL_KEYS = ['Index Cond', 'Hash Cond', 'Merge Cond', 'Join Filter', 'Recheck Cond', 'Filter', 'Sort Key', 'Group Key', 'Cache Key']

function build(raw: Raw, nextId: () => string): PlanNode {
  const labelKey = LABEL_KEYS.find((k) => raw.props[k])
  const labelValue = labelKey && raw.props[labelKey]
  const condition = labelKey ? `${labelKey}: ${Array.isArray(labelValue) ? labelValue.join(', ') : labelValue}` : undefined
  const node = makeNode(nextId(), {
    op: raw.op,
    kind: kindOf(raw),
    table: raw.table,
    index: raw.index,
    label: [raw.role, condition].filter(Boolean).join(' · ') || undefined,
    cost: raw.cost,
    rows: raw.rows,
    timeMs: raw.timeMs,
    actualRows: raw.actualRows,
    loops: raw.loops,
    details: { ...raw.props, ...(raw.role ? { 'Subplan Name': raw.role } : {}), ...(raw.loops === 0 ? { never_executed: true } : {}) },
  })
  node.children = raw.children.map((c) => build(c, nextId))
  node.rowsOut = raw.actualRows !== undefined ? raw.actualRows * (raw.loops ?? 1) : raw.rows
  // The index of a bitmap scan sits on its child; repeat it on the node that names the table.
  if (/Bitmap Heap Scan$/.test(raw.op) && node.children.length === 1) node.index ??= node.children[0].index
  return node
}

/**
 * Fills the bars. PostgreSQL reports time and cost per loop, so both are multiplied out.
 * Inside a Gather the loops run side by side in several processes: those are averaged, to stay close to elapsed time.
 */
function setMetrics(n: PlanNode, analyzed: boolean, processes = 1, repeats = 1) {
  const loops = n.loops ?? 1
  n.metric = analyzed ? ((n.timeMs ?? 0) * loops) / Math.max(1, Math.min(loops, processes)) : (n.cost ?? 0) * repeats
  const workers = /^Gather/.test(n.op) ? Number(n.details['Workers Launched'] ?? n.details['Workers Planned'] ?? 0) : 0
  const joined = n.children.filter((c) => !c.details['Subplan Name'])
  for (const c of n.children) {
    const inner = /^Nested Loop/.test(n.op) && c === joined[1] && !/^(Materialize|Memoize)$/.test(c.op)
    setMetrics(c, analyzed, workers ? workers + 1 : processes, inner ? repeats * Math.max(1, joined[0].rows ?? 1) : repeats)
  }
}

/** A CTE's time is reported on the CTE and again on whatever scans it. Take it off the scans. */
function removeCteOverlap(holder: PlanNode) {
  for (const cte of holder.children) {
    const name = String(cte.details['Subplan Name'] ?? '').match(/^CTE (.+)$/)?.[1]
    if (!name) continue
    let left = cte.metric
    const visit = (n: PlanNode): number => {
      if (n === cte) return 0
      let taken = 0
      if (/^CTE Scan/.test(n.op) && n.table === name) {
        taken = Math.min(left, n.metric)
        left -= taken
      }
      for (const c of n.children) taken += visit(c)
      if (n !== holder) n.metric = Math.max(0, n.metric - taken)
      return taken
    }
    visit(holder)
  }
  holder.children.forEach(removeCteOverlap)
}

/** Children can still add up to more than their parent (a Limit stops early, a subplan is reused). Shrink them to fit. */
function fitChildren(n: PlanNode) {
  const sum = n.children.reduce((s, c) => s + c.metric, 0)
  if (sum > n.metric && n.metric > 0) for (const c of n.children) walk(c, (x) => (x.metric *= n.metric / sum))
  n.children.forEach(fitChildren)
}

function finish(raw: Raw, prefix: string): { root: PlanNode; analyzed: boolean } {
  const root = build(raw, idFactory(prefix))
  const analyzed = root.timeMs !== undefined
  setMetrics(root, analyzed)
  if (analyzed) removeCteOverlap(root)
  fitChildren(root)
  return { root, analyzed }
}

/** Parses the default text output of PostgreSQL EXPLAIN / EXPLAIN (ANALYZE, BUFFERS). */
export const parsePgText = (input: string) => finish(readText(input), 'p')
/** Parses PostgreSQL EXPLAIN (FORMAT JSON), with or without ANALYZE. */
export const parsePgJson = (doc: unknown) => finish(readJson(doc), 'p')
