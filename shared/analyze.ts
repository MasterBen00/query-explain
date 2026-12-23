import { finalizeMetrics, isObj, walk } from './node'
import { looksLikeEsDsl, parseEsDsl } from './parsers/es-dsl'
import { looksLikeEsProfile, parseEsProfile } from './parsers/es-profile'
import { parseMysqlJson } from './parsers/mysql-json'
import { looksLikeExplainTable, parseMysqlTable } from './parsers/mysql-table'
import { parseMysqlTree, stripCliBox } from './parsers/mysql-tree'
import { looksLikePgJson, looksLikePgText, parsePgJson, parsePgText } from './parsers/postgres'
import { runRules } from './rules'
import { FORMAT_LABELS, ParseError, type AnalyzeResult, type FormatChoice, type PlanFormat, type PlanNode } from './types'

export const MAX_INPUT_BYTES = 200 * 1024
/** Deeper than any real plan; keeps recursive parsing and the recursive tree view safe. */
export const MAX_DEPTH = 250

/** Tolerant JSON parse: also accepts JSON wrapped in a mysql CLI box or with trailing junk. */
export function parseJsonLoose(input: string): unknown | undefined {
  const t = input.trim()
  try {
    return JSON.parse(t)
  } catch {
    /* fall through */
  }
  const start = t.indexOf('{')
  const end = t.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  const inner = stripCliBox(t.slice(start, end + 1))
  try {
    return JSON.parse(inner)
  } catch {
    try {
      return JSON.parse(t.slice(start, end + 1))
    } catch {
      return parsePsqlJson(t)
    }
  }
}

/** psql ends every line of a multi-line cell with "+", and PostgreSQL wraps its plan in an array. */
function parsePsqlJson(t: string): unknown | undefined {
  const start = t.search(/[[{]/)
  const end = Math.max(t.lastIndexOf(']'), t.lastIndexOf('}'))
  try {
    return JSON.parse(t.slice(start, end + 1).replace(/[ \t]*\+[ \t]*$/gm, ''))
  } catch {
    return undefined
  }
}

/** Guesses the format of the pasted text. Returns null if nothing matches. */
export function detectFormat(input: string): PlanFormat | null {
  const t = input.trim()
  if (!t) return null
  if (t.includes('{')) {
    const doc = parseJsonLoose(t)
    if (isObj(doc) || Array.isArray(doc)) {
      const o = (Array.isArray(doc) ? doc[0] : doc) as unknown
      if (isObj(o)) {
        if (isObj(o.query_block) || isObj(o.EXPLAIN) || typeof o.operation === 'string') return 'mysql-json'
        if (looksLikePgJson(o)) return 'pg-json'
        if (looksLikeEsProfile(o)) return 'es-profile'
        if (looksLikeEsDsl(o)) return 'es-dsl'
      }
    }
  }
  if (looksLikePgText(t)) return 'pg-text'
  if (/^\s*(\|\s*)?->\s/m.test(t) || /EXPLAIN:\s*->/.test(t)) return 'mysql-tree'
  if (looksLikeExplainTable(t)) return 'mysql-table'
  return null
}

function parseAs(format: PlanFormat, input: string): { root: PlanNode; analyzed?: boolean } {
  if (format === 'mysql-tree') return parseMysqlTree(input)
  if (format === 'mysql-table') return parseMysqlTable(input)
  if (format === 'pg-text') return parsePgText(input)
  const doc = parseJsonLoose(input)
  if (doc === undefined) throw new ParseError('This does not look like valid JSON.')
  if (format === 'mysql-json') return parseMysqlJson(doc)
  if (format === 'pg-json') return parsePgJson(doc)
  if (format === 'es-profile') return parseEsProfile(doc)
  return parseEsDsl(doc)
}

/** Iterative, so it can't overflow the stack on hostile input. */
function maxDepth(root: PlanNode): number {
  let max = 0
  const stack: [PlanNode, number][] = [[root, 1]]
  while (stack.length) {
    const [n, d] = stack.pop()!
    if (d > max) max = d
    for (const c of n.children) stack.push([c, d + 1])
  }
  return max
}

const METRIC: Record<PlanFormat, { label: string; unit: string }> = {
  'mysql-json': { label: 'cost', unit: '' },
  'mysql-tree': { label: 'cost', unit: '' },
  'mysql-table': { label: 'est. rows examined', unit: '' },
  'pg-text': { label: 'cost', unit: '' },
  'pg-json': { label: 'cost', unit: '' },
  'es-dsl': { label: 'heuristic weight', unit: '' },
  'es-profile': { label: 'time', unit: 'ms' },
}

/**
 * The whole pipeline: detect (unless forced) → parse → metrics / hot path → rules.
 * Throws ParseError with a human-readable message when the input can't be read.
 */
export function analyze(input: string, choice: FormatChoice = 'auto'): AnalyzeResult {
  if (!input.trim()) throw new ParseError('Paste a query plan first.')
  if (new TextEncoder().encode(input).length > MAX_INPUT_BYTES) {
    throw new ParseError(`Input is larger than ${MAX_INPUT_BYTES / 1024} KB.`)
  }
  const format = choice === 'auto' ? detectFormat(input) : choice
  if (!format) {
    if (/^[[{]/.test(input.trim()) && parseJsonLoose(input) === undefined) {
      throw new ParseError('This looks like JSON but does not parse. Is the paste truncated or missing a closing bracket?')
    }
    throw new ParseError(
      'Could not recognise this input. Supported: MySQL EXPLAIN (tabular, FORMAT=JSON, FORMAT=TREE / ANALYZE), PostgreSQL EXPLAIN (text or JSON) and Elasticsearch query DSL or profile output.',
    )
  }
  let parsed: { root: PlanNode; analyzed?: boolean }
  try {
    parsed = parseAs(format, input)
  } catch (e) {
    if (e instanceof RangeError) throw new ParseError('This plan is nested too deeply to display.')
    throw e
  }
  const { root, analyzed } = parsed
  if (maxDepth(root) > MAX_DEPTH) throw new ParseError(`This plan is nested more than ${MAX_DEPTH} levels deep, which is too deep to display.`)
  finalizeMetrics(root)
  const warnings = runRules(format, root)

  let nodeCount = 0
  let hottest: PlanNode | undefined
  walk(root, (n) => {
    nodeCount++
    if (n.selfMetric > 0 && (!hottest || n.selfMetric > hottest.selfMetric)) hottest = n
  })

  const metric = analyzed ? { label: 'actual time', unit: 'ms' } : METRIC[format]
  return {
    format,
    formatLabel: FORMAT_LABELS[format] + (analyzed && (format === 'mysql-tree' || format.startsWith('pg-')) ? ' (analyzed)' : ''),
    metricLabel: metric.label,
    metricUnit: metric.unit,
    maxMetric: root.metric,
    nodeCount,
    root,
    warnings,
    counts: {
      critical: warnings.filter((w) => w.severity === 'critical').length,
      warn: warnings.filter((w) => w.severity === 'warn').length,
      info: warnings.filter((w) => w.severity === 'info').length,
    },
    hottestNodeId: hottest?.id,
  }
}

export { ParseError }
