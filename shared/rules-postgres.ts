import type { PlanNode, PlanWarning } from './types'

export const PG_LIMITS = {
  scanWarnRows: 1_000,
  scanCriticalRows: 100_000,
  /** A sequential scan is the right choice when it keeps more than this share of the rows. */
  selectiveShare: 0.2,
  /** Without ANALYZE the number of rows read is unknown; cost stands in for table size. */
  scanWarnCost: 2_000,
  bigSortRows: 100_000,
  estimateRatioWarn: 10,
  estimateRatioCritical: 100,
  estimateMinRows: 100,
  loopOuterRows: 1_000,
  loopHugeOuterRows: 100_000,
  loopScanWork: 100_000,
  subplanLoopsWarn: 100,
  subplanLoopsCritical: 1_000,
  heapFetches: 1_000,
  lossyBlocks: 1_000,
  jitMinMs: 50,
  jitShare: 0.25,
}

type Add = (node: PlanNode, warning: Omit<PlanWarning, 'id' | 'nodeId'>) => void

const fmt = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e5 ? `${Math.round(n / 1e3)}K` : Math.round(n).toLocaleString('en-US')
const size = (kb: number) => (kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb} kB`)
const fact = (n: PlanNode, key: string) => Number(n.details[key] ?? 0)
const tbl = (n: PlanNode) => (n.table ? `\`${n.table}\`` : 'this table')
const skip = (n: PlanNode) => n.details.never_executed === true

/** Rows a scan looked at in total. PostgreSQL's own row count is what is left after the filter. */
function rowsRead(n: PlanNode): number | undefined {
  if (n.actualRows === undefined) return undefined
  return (n.actualRows + fact(n, 'Rows Removed by Filter')) * (n.loops ?? 1)
}

/** The sequential scan that runs again on every loop, looking through wrappers that don't cache their input. */
function rescanned(n: PlanNode): PlanNode | undefined {
  if (n.kind === 'full-scan') return n
  return n.children.length === 1 && /^(Subquery Scan|Limit|Result|Aggregate)$/.test(n.op) ? rescanned(n.children[0]) : undefined
}

export function postgresRules(root: PlanNode, add: Add) {
  /** Returns true when this subtree already carries an estimate warning: errors spread upwards, so only the source is flagged. */
  const visit = (n: PlanNode, underLimit: boolean): boolean => {
    const loopScan = nestedLoop(n, add)
    let flaggedBelow = false
    for (const c of n.children) {
      if (visit(c, underLimit || n.kind === 'limit')) flaggedBelow = true
    }
    if (skip(n)) return flaggedBelow
    if (n.kind === 'full-scan' && !n.warnings.length && n !== loopScan) sequentialScan(n, add)
    indexScan(n, add)
    memory(n, add)
    subplan(n, add)
    workers(n, add)
    return flaggedBelow || estimate(n, underLimit, add)
  }
  visit(root, false)
  jit(root, add)
}

function sequentialScan(n: PlanNode, add: Add) {
  if (!n.details.Filter) return // reading everything was asked for
  const read = rowsRead(n)
  const fix = `If this query runs often, index the columns in the filter, e.g. CREATE INDEX CONCURRENTLY ON ${n.table ?? 'tbl'} (col_a, col_b), with equality columns first. If an index already exists, check that the column isn't wrapped in a function or cast, and run ANALYZE ${n.table ?? 'tbl'}.`
  if (read === undefined) {
    if ((n.cost ?? 0) < PG_LIMITS.scanWarnCost) return
    add(n, {
      rule: 'pg-seq-scan',
      severity: 'warn',
      title: `Sequential scan with a filter on ${tbl(n)}`,
      explanation: 'PostgreSQL reads the whole table and checks the filter on every row. This plan has no measurements, so it does not show how many rows are thrown away.',
      fix: `Run EXPLAIN (ANALYZE, BUFFERS) and look at "Rows Removed by Filter". ${fix}`,
    })
    return
  }
  const kept = (n.actualRows ?? 0) * (n.loops ?? 1)
  if (read < PG_LIMITS.scanWarnRows || kept / read > PG_LIMITS.selectiveShare) return
  add(n, {
    rule: 'pg-seq-scan',
    severity: read >= PG_LIMITS.scanCriticalRows ? 'critical' : 'warn',
    title: `Sequential scan on ${tbl(n)} reads ${fmt(read)} rows to keep ${fmt(kept)}`,
    explanation: 'PostgreSQL reads the whole table and throws most rows away. The work grows with the table, even when the result stays small.',
    fix,
  })
}

function indexScan(n: PlanNode, add: Add) {
  if (n.kind !== 'index-lookup' && n.kind !== 'index-scan') return
  const loops = n.loops ?? 1
  const kept = (n.actualRows ?? 0) * loops
  const removed = fact(n, 'Rows Removed by Filter') * loops
  if (removed >= PG_LIMITS.scanWarnRows && removed >= kept * 10) {
    add(n, {
      rule: 'pg-index-filter',
      severity: removed >= PG_LIMITS.scanCriticalRows ? 'critical' : 'warn',
      title: `Index on ${tbl(n)} finds ${fmt(removed + kept)} rows, then the filter drops ${fmt(removed)}`,
      explanation: 'The index only covers part of the condition. Each extra row is fetched from the table before it can be rejected.',
      fix: 'Add the filtered column to the index after the equality columns, or use a partial index when the filter is a fixed value (WHERE status = \'open\').',
    })
  }
  const fetches = fact(n, 'Heap Fetches')
  if (fetches >= PG_LIMITS.heapFetches && fetches >= kept * 0.1) {
    add(n, {
      rule: 'pg-heap-fetches',
      severity: 'warn',
      title: `Index-only scan still visited ${tbl(n)} ${fmt(fetches)} times`,
      explanation: 'An index-only scan can skip the table only for pages marked all-visible. Recently changed pages are not marked until VACUUM runs.',
      fix: `Run VACUUM ${n.table ?? 'tbl'}. If it keeps coming back, make autovacuum run more often on this table.`,
    })
  }
  const lossy = fact(n, 'Lossy Heap Blocks')
  if (lossy >= PG_LIMITS.lossyBlocks) {
    add(n, {
      rule: 'pg-lossy-bitmap',
      severity: 'warn',
      title: `Bitmap ran out of memory (${fmt(lossy)} lossy blocks)`,
      explanation: 'The bitmap did not fit in work_mem, so PostgreSQL remembered whole pages and had to recheck every row on them.',
      fix: 'Raise work_mem for this query (SET LOCAL work_mem = \'64MB\'), or use a more selective index.',
    })
  }
}

function memory(n: PlanNode, add: Add) {
  const memoryFix = 'Raise work_mem for this query only (SET LOCAL work_mem = \'64MB\'). Every sort and hash in every connection can use that much, so avoid a large global value.'
  if (n.kind === 'sort') {
    const rows = n.children[0]?.rowsOut ?? n.rowsOut
    if (n.details['Sort Space Type'] === 'Disk') {
      add(n, {
        rule: 'pg-sort-spill',
        severity: 'critical',
        title: `Sort spilled ${size(fact(n, 'Sort Space Used'))} to disk`,
        explanation: 'The rows did not fit in work_mem, so PostgreSQL sorted them in temporary files.',
        fix: `Create an index that already has the ORDER BY order (after any equality columns), or sort fewer rows and columns. ${memoryFix}`,
      })
    } else if (rows !== undefined && rows >= PG_LIMITS.bigSortRows) {
      add(n, {
        rule: 'pg-big-sort',
        severity: 'warn',
        title: `Sorts ~${fmt(rows)} rows`,
        explanation: 'All of these rows must be read and sorted before the first one is returned.',
        fix: 'Create an index whose columns match the ORDER BY (after any equality columns), especially when the query has a LIMIT.',
      })
    }
  }
  const disk = fact(n, 'Disk Usage')
  if (fact(n, 'Hash Batches') > 1 || disk > 0) {
    add(n, {
      rule: 'pg-hash-spill',
      severity: 'warn',
      title: disk > 0 ? `${n.op} spilled ${size(disk)} to disk` : `Hash table split into ${fmt(fact(n, 'Hash Batches'))} batches on disk`,
      explanation: 'The hash table did not fit in memory (work_mem × hash_mem_multiplier), so parts of it went through temporary files.',
      fix: `Filter earlier or select fewer columns so the hash is smaller. ${memoryFix}`,
    })
  }
}

function estimate(n: PlanNode, underLimit: boolean, add: Add): boolean {
  // Limits stop early, bitmap AND/OR nodes never report rows.
  if (n.rows === undefined || n.actualRows === undefined || n.kind === 'limit' || /^Bitmap(And|Or)$/.test(n.op)) return false
  if (underLimit && n.actualRows < n.rows) return false
  const est = Math.max(n.rows, 1)
  const act = Math.max(n.actualRows, 1)
  const ratio = Math.max(est / act, act / est)
  if (ratio < PG_LIMITS.estimateRatioWarn || Math.max(est, act) < PG_LIMITS.estimateMinRows) return false
  add(n, {
    rule: 'pg-bad-estimate',
    severity: ratio >= PG_LIMITS.estimateRatioCritical ? 'critical' : 'warn',
    title: `Row estimate off by ${Math.round(ratio)}× on ${n.table ? tbl(n) : n.op} (est. ${fmt(n.rows)}, actual ${fmt(n.actualRows)})`,
    explanation: 'The planner chose joins and memory for a different number of rows. The steps above this one inherit the mistake.',
    fix: `Run ANALYZE${n.table ? ` ${n.table}` : ' on the tables involved'}. If columns depend on each other, add extended statistics (CREATE STATISTICS … ON col_a, col_b FROM …). For skewed data raise the column's statistics target.`,
  })
  return true
}

/** Returns the scan it blamed, so that scan isn't reported twice. */
function nestedLoop(n: PlanNode, add: Add): PlanNode | undefined {
  if (!/^Nested Loop/.test(n.op) || skip(n)) return
  const [outer, inner] = n.children.filter((c) => !c.details['Subplan Name'])
  if (!outer || !inner || skip(inner) || outer.rowsOut === undefined) return
  const times = inner.loops ?? outer.rowsOut
  const scan = rescanned(inner)
  if (scan) {
    const work = rowsRead(scan) ?? times * (scan.cost ?? 0)
    if (times < PG_LIMITS.loopOuterRows || work < PG_LIMITS.loopScanWork) return
    add(scan, {
      rule: 'pg-nested-loop-scan',
      severity: 'critical',
      title: `Nested loop scans ${tbl(scan)} ~${fmt(times)} times`,
      explanation: 'The inner table is read from start to finish once for every outer row.',
      fix: `Index the join column on ${tbl(scan)} so each pass becomes an index lookup. If the planner expected few outer rows, fix the row estimate first.`,
    })
    return scan
  }
  if (times >= PG_LIMITS.loopHugeOuterRows && !/^(Materialize|Memoize)$/.test(inner.op)) {
    add(inner, {
      rule: 'pg-nested-loop-large',
      severity: 'warn',
      title: `Nested loop repeats its inner side ~${fmt(times)} times`,
      explanation: 'Even a fast index lookup adds up when it runs this often. A hash join usually wins at this size.',
      fix: 'Filter the outer side earlier. If the planner expected far fewer rows, run ANALYZE so it can pick a hash join.',
    })
  }
  return
}

function subplan(n: PlanNode, add: Add) {
  const name = String(n.details['Subplan Name'] ?? '')
  const loops = n.loops ?? 1
  if (!name.startsWith('SubPlan') || loops < PG_LIMITS.subplanLoopsWarn) return
  add(n, {
    rule: 'pg-correlated-subplan',
    severity: loops >= PG_LIMITS.subplanLoopsCritical ? 'critical' : 'warn',
    title: `Subquery runs ${fmt(loops)} times`,
    explanation: 'The subquery uses a value from the outer query, so it runs again for each outer row.',
    fix: 'Rewrite it as a JOIN to a grouped subquery or a LATERAL join. If it has to stay, index the column it looks up.',
  })
}

function workers(n: PlanNode, add: Add) {
  const planned = fact(n, 'Workers Planned')
  const launched = n.details['Workers Launched']
  if (launched === undefined || Number(launched) >= planned) return
  add(n, {
    rule: 'pg-workers',
    severity: 'info',
    title: `Only ${launched} of ${planned} parallel workers started`,
    explanation: 'Other queries were using the worker pool, so this run was slower than the planner expected.',
    fix: 'Check max_parallel_workers and max_worker_processes if this happens regularly.',
  })
}

function jit(root: PlanNode, add: Add) {
  const ms = fact(root, 'JIT Time')
  const total = fact(root, 'Execution Time') || root.timeMs || 0
  if (ms < PG_LIMITS.jitMinMs || ms < total * PG_LIMITS.jitShare) return
  add(root, {
    rule: 'pg-jit',
    severity: 'warn',
    title: `JIT compilation took ${fmt(ms)} ms of ${fmt(total)} ms`,
    explanation: 'PostgreSQL compiled parts of this query to machine code, which cost more time than a short query can win back.',
    fix: 'Try SET jit = off for this query. If it helps, raise jit_above_cost.',
  })
}
