/** Every input format the visualizer understands. */
export type PlanFormat = 'mysql-json' | 'mysql-tree' | 'mysql-table' | 'pg-text' | 'pg-json' | 'es-dsl' | 'es-profile'
export type FormatChoice = PlanFormat | 'auto'

export const FORMAT_LABELS: Record<PlanFormat, string> = {
  'mysql-json': 'MySQL EXPLAIN FORMAT=JSON',
  'mysql-tree': 'MySQL EXPLAIN ANALYZE / FORMAT=TREE',
  'mysql-table': 'MySQL tabular EXPLAIN',
  'pg-text': 'PostgreSQL EXPLAIN',
  'pg-json': 'PostgreSQL EXPLAIN (FORMAT JSON)',
  'es-dsl': 'Elasticsearch query DSL',
  'es-profile': 'Elasticsearch profile response',
}

export type Severity = 'critical' | 'warn' | 'info'

/**
 * Broad node category. Drives the dot colour in the UI and lets the rules
 * engine reason about nodes without caring which format they came from.
 */
export type NodeKind =
  | 'root'
  | 'select'
  | 'full-scan'
  | 'index-scan'
  | 'index-lookup'
  | 'join'
  | 'sort'
  | 'temp'
  | 'group'
  | 'filter'
  | 'subquery'
  | 'limit'
  | 'union'
  | 'es-bool'
  | 'es-clause'
  | 'es-leaf'
  | 'es-agg'
  | 'es-shard'
  | 'es-collector'
  | 'other'

/** Semantic flags shared by all MySQL formats (and a few ES ones). */
export type NodeFlag =
  | 'filesort'
  | 'temporary'
  | 'dependent'
  | 'join-buffer'
  | 'using-index'
  | 'single-row'
  | 'scoring'
  | 'non-scoring'
  | 'leading-wildcard'
  | 'regexp'
  | 'script'

export interface PlanNode {
  id: string
  /** Operation, e.g. "Nested loop inner join", "Table scan", "bool", "terms agg". */
  op: string
  kind: NodeKind
  /** Short secondary text (condition, description, field:value). */
  label?: string
  table?: string
  index?: string
  /** MySQL access type (ALL, index, range, ref, eq_ref, const, ...). */
  accessType?: string
  possibleKeys?: string[]
  /** Estimated rows examined per scan / per loop. */
  rows?: number
  /** Actual rows per loop (EXPLAIN ANALYZE). */
  actualRows?: number
  loops?: number
  /** Rows this node hands to its parent / to the next join step. */
  rowsOut?: number
  cost?: number
  timeMs?: number
  /** ES: field and value the leaf query targets. */
  field?: string
  value?: string
  /** Number used for the bar (cost, ms, est. rows or heuristic weight). Cumulative (includes children). */
  metric: number
  /** metric minus children's metric (never negative). */
  selfMetric: number
  flags: NodeFlag[]
  /** On the path from the root through the most expensive child at each level. */
  hot?: boolean
  /** Warning ids attached to this node. */
  warnings: string[]
  /** Raw source fields, shown in the details panel. */
  details: Record<string, unknown>
  children: PlanNode[]
}

export interface PlanWarning {
  id: string
  rule: string
  severity: Severity
  title: string
  explanation: string
  fix: string
  nodeId?: string
}

export interface AnalyzeResult {
  format: PlanFormat
  formatLabel: string
  /** What the bars measure, e.g. "cost", "time (ms)". */
  metricLabel: string
  /** Unit suffix for formatting, e.g. "ms". */
  metricUnit: string
  maxMetric: number
  nodeCount: number
  root: PlanNode
  warnings: PlanWarning[]
  counts: Record<Severity, number>
  /** Id of the node with the highest self metric. */
  hottestNodeId?: string
}

export class ParseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ParseError'
  }
}
