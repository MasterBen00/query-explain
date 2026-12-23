import { walk } from './node'
import { EXACT_QUERY_TYPES } from './parsers/es-dsl'
import { postgresRules } from './rules-postgres'
import type { PlanFormat, PlanNode, PlanWarning, Severity } from './types'

/** Thresholds, exported so tests and docs can refer to them. */
export const LIMITS = {
  fullScanWarnRows: 1_000,
  fullScanCriticalRows: 100_000,
  indexScanWarnRows: 50_000,
  bigSortRows: 100_000,
  estimateRatioWarn: 10,
  estimateRatioCritical: 100,
  estimateMinRows: 100,
  nestedLoopOuterRows: 1_000,
  nestedLoopHugeOuterRows: 100_000,
  dependentLoopsCritical: 1_000,
  esMaxResultWindow: 10_000,
  esDeepFrom: 1_000,
  esTermsSizeWarn: 1_000,
  esTermsSizeCritical: 10_000,
  esBucketsWarn: 10_000,
  esDominantShare: 0.5,
  esDominantMinMs: 5,
  esDominantCriticalMs: 100,
}

const HIGH_CARDINALITY_FIELD = /(^|[._])(id|uuid|guid|email|session(_id)?|ip|url|user_?id|trace_?id|request_?id|token|hash|timestamp)$/i

interface Ctx {
  format: PlanFormat
  root: PlanNode
  out: PlanWarning[]
}

function add(ctx: Ctx, node: PlanNode | undefined, w: Omit<PlanWarning, 'id' | 'nodeId'>) {
  // One warning per rule per node.
  if (node && ctx.out.some((x) => x.rule === w.rule && x.nodeId === node.id)) return
  // Same finding on another shard / repeated clause: keep the first.
  if (ctx.out.some((x) => x.rule === w.rule && x.title === w.title)) return
  const id = `w${ctx.out.length + 1}`
  ctx.out.push({ ...w, id, nodeId: node?.id })
  node?.warnings.push(id)
}

const fmt = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e5 ? `${Math.round(n / 1e3)}K` : Math.round(n).toLocaleString('en-US')
const tbl = (n: PlanNode) => (n.table ? `\`${n.table}\`` : 'this table')

/** Best row figure for "how many rows did this step read": actual × loops when known, else estimate. */
function rowsRead(n: PlanNode): number | undefined {
  if (n.actualRows !== undefined) return n.actualRows * (n.loops ?? 1)
  return n.rows
}

/* -------------------------------------------------------------- MySQL -- */

function mysqlRules(ctx: Ctx) {
  walk(ctx.root, (n) => {
    const rows = rowsRead(n)

    // Full table scan on a big table.
    if (n.kind === 'full-scan' && rows !== undefined && rows >= LIMITS.fullScanWarnRows && !n.table?.startsWith('<')) {
      const sev: Severity = rows >= LIMITS.fullScanCriticalRows ? 'critical' : 'warn'
      add(ctx, n, {
        rule: 'full-table-scan',
        severity: sev,
        title: `Full table scan on ${tbl(n)} (${fmt(rows)} rows)`,
        explanation: `MySQL reads every row of ${tbl(n)} and checks the WHERE condition on each one. Cost grows linearly with the table, so this gets slower as data grows.`,
        fix: n.possibleKeys?.length
          ? `An index exists (${n.possibleKeys.join(', ')}) but isn't used. Check that the WHERE columns aren't wrapped in functions or implicit type casts, and that the condition is selective enough. Try ANALYZE TABLE to refresh statistics.`
          : `Add an index on the columns used in WHERE / JOIN for ${tbl(n)} (put equality columns first, then range columns), e.g. CREATE INDEX idx_... ON ${n.table ?? 'tbl'} (col_a, col_b).`,
      })
    }

    // Full index scan (type=index) over many rows.
    if (n.kind === 'index-scan' && rows !== undefined && rows >= LIMITS.indexScanWarnRows) {
      add(ctx, n, {
        rule: 'full-index-scan',
        severity: 'warn',
        title: `Full index scan on ${tbl(n)} (${fmt(rows)} rows)`,
        explanation: 'The whole index is read end to end. It is cheaper than a table scan (smaller, often covering), but still touches every entry.',
        fix: 'Add a WHERE-selective index, or make the leading index column match the filter so MySQL can do a range or ref lookup instead.',
      })
    }

    // possible_keys present but key NULL.
    if (n.possibleKeys?.length && !n.index && n.accessType && n.kind !== 'full-scan') {
      add(ctx, n, {
        rule: 'unused-index',
        severity: 'warn',
        title: `Index available on ${tbl(n)} but not used`,
        explanation: `possible_keys lists ${n.possibleKeys.join(', ')}, yet key is NULL: the optimizer decided none of them helps.`,
        fix: 'Check for functions on indexed columns, mismatched collations or types, leading wildcards in LIKE, or OR conditions across columns. Refresh statistics with ANALYZE TABLE; FORCE INDEX is a last resort.',
      })
    }

    // Filesort.
    if (n.flags.includes('filesort')) {
      const sorted = n.kind === 'sort' ? (rowsRead(n.children[0] ?? n) ?? rowsRead(n)) : rows
      const big = sorted !== undefined && sorted >= LIMITS.bigSortRows
      add(ctx, n, {
        rule: 'filesort',
        severity: big ? 'critical' : 'warn',
        title: `Using filesort${sorted !== undefined ? ` (~${fmt(sorted)} rows)` : ''}`,
        explanation: 'Rows are sorted after they are read instead of being returned in index order. Large sorts spill to disk (sort_buffer_size) and must finish before the first row is returned.',
        fix: 'Create an index whose columns match the ORDER BY (after any equality WHERE columns), e.g. (status, created_at) for WHERE status = ? ORDER BY created_at. Keep the sort direction consistent, or add a LIMIT.',
      })
    }

    // Temporary table.
    if (n.flags.includes('temporary') && n.kind !== 'subquery') {
      add(ctx, n, {
        rule: 'temporary-table',
        severity: 'warn',
        title: 'Using temporary table',
        explanation: 'MySQL builds an internal temporary table (typically for GROUP BY, DISTINCT or UNION). Big ones move from memory to disk.',
        fix: 'Index the GROUP BY / DISTINCT columns so groups come out pre-sorted, make GROUP BY and ORDER BY use the same columns, or pre-aggregate in a summary table.',
      })
    }

    // Estimate vs. actual mismatch (EXPLAIN ANALYZE).
    // (Limit / top-N sort nodes stop early by design, so their counts are expected to differ.)
    const stopsEarly = n.kind === 'limit' || (n.kind === 'sort' && /limit input/i.test(n.label ?? n.op))
    if (n.rows !== undefined && n.actualRows !== undefined && !n.details.never_executed && !stopsEarly) {
      const est = Math.max(n.rows, 1)
      const act = Math.max(n.actualRows, 1)
      const ratio = Math.max(est / act, act / est)
      if (ratio >= LIMITS.estimateRatioWarn && Math.max(n.rows, n.actualRows) >= LIMITS.estimateMinRows) {
        add(ctx, n, {
          rule: 'bad-estimate',
          severity: ratio >= LIMITS.estimateRatioCritical ? 'critical' : 'warn',
          title: `Row estimate off by ${Math.round(ratio)}× (est. ${fmt(n.rows)}, actual ${fmt(n.actualRows)})`,
          explanation: 'The optimizer chose this plan believing a different row count. Bad estimates lead to the wrong join order or join algorithm.',
          fix: 'Run ANALYZE TABLE on the tables involved; for skewed columns add a histogram (ANALYZE TABLE t UPDATE HISTOGRAM ON col). Correlated predicates may need a composite index.',
        })
      }
    }

    // Dependent (correlated) subquery.
    if (n.flags.includes('dependent')) {
      const loops = n.loops ?? n.children.find((c) => c.loops !== undefined)?.loops
      add(ctx, n, {
        rule: 'dependent-subquery',
        severity: loops !== undefined && loops >= LIMITS.dependentLoopsCritical ? 'critical' : 'warn',
        title: `Dependent subquery${loops !== undefined ? ` (runs ${fmt(loops)}×)` : ''}`,
        explanation: 'The subquery references columns from the outer query, so MySQL re-executes it once for every outer row.',
        fix: 'Rewrite it as a JOIN (or a JOIN against a derived table with GROUP BY), or use EXISTS with an index on the correlated column so each execution is a cheap lookup.',
      })
    }

    // Nested loop with large outer input.
    if (n.kind === 'join' && n.children.length >= 2) {
      for (let i = 1; i < n.children.length; i++) {
        const outer = n.children[i - 1]
        const inner = n.children[i]
        const outerRows = outer.rowsOut ?? rowsRead(outer)
        if (outerRows === undefined) continue
        const innerScans = inner.kind === 'full-scan' || inner.kind === 'index-scan' || containsKind(inner, 'full-scan')
        if (/hash/i.test(n.op)) continue // hash joins build once
        if (outerRows >= LIMITS.nestedLoopOuterRows && innerScans && !inner.flags.includes('join-buffer')) {
          add(ctx, inner, {
            rule: 'nested-loop-scan',
            severity: 'critical',
            title: `Nested loop scans ${tbl(inner)} for each of ~${fmt(outerRows)} outer rows`,
            explanation: `For every row from ${tbl(outer)}, the inner side is read in full. Work grows as outer rows × inner rows.`,
            fix: `Index the join column on ${tbl(inner)} so each probe becomes an index lookup, or filter the outer side down first. On MySQL 8.0.18+ an equi-join without an index can use a hash join.`,
          })
        } else if (outerRows >= LIMITS.nestedLoopHugeOuterRows && !inner.flags.includes('single-row')) {
          add(ctx, inner, {
            rule: 'nested-loop-large-outer',
            severity: 'warn',
            title: `Nested loop with ~${fmt(outerRows)} outer rows`,
            explanation: `The inner side (${tbl(inner)}) is probed once per outer row. Even with an index that is a lot of random lookups.`,
            fix: 'Filter the driving table more aggressively, reorder the join so the smaller result drives it, or use a covering index for the inner lookup.',
          })
        }
      }
    }

    if (n.flags.includes('join-buffer') && n.kind !== 'join') {
      add(ctx, n, {
        rule: 'join-buffer',
        severity: 'info',
        title: `Join buffer on ${tbl(n)}`,
        explanation: 'No index can serve this join, so MySQL buffers rows (Block Nested Loop / hash join).',
        fix: `Add an index on the join column of ${tbl(n)}.`,
      })
    }
  })
}

function containsKind(n: PlanNode, kind: PlanNode['kind']): boolean {
  if (n.kind === kind) return true
  // Look through filters / single-child wrappers only, not whole subtrees.
  return n.children.length === 1 && (n.kind === 'filter' || n.kind === 'other') ? containsKind(n.children[0], kind) : false
}

/* ------------------------------------------------------ Elasticsearch -- */

function esCommonQueryRules(ctx: Ctx, n: PlanNode) {
  if (n.flags.includes('leading-wildcard')) {
    add(ctx, n, {
      rule: 'es-leading-wildcard',
      severity: 'critical',
      title: `Leading wildcard${n.field ? ` on "${n.field}"` : ''}${n.value ? `: ${n.value}` : n.label ? `: ${n.label}` : ''}`,
      explanation: 'A pattern that starts with * or ? cannot use the term index prefix, so Elasticsearch walks every term in the field. Cost scales with the number of unique terms.',
      fix: 'Index the field with an ngram / edge_ngram analyzer or use the "wildcard" field type, match on a tokenized text field, or reverse the string into a second field so the wildcard becomes a suffix.',
    })
  } else if (n.flags.includes('regexp')) {
    add(ctx, n, {
      rule: 'es-regexp',
      severity: 'warn',
      title: `Regexp query${n.field ? ` on "${n.field}"` : ''}`,
      explanation: 'Regular expressions are compiled into an automaton and matched against the terms dictionary, which is expensive on high-cardinality fields.',
      fix: 'Anchor the pattern with a literal prefix, prefer prefix/term queries, or index the extracted value into its own keyword field at ingest time.',
    })
  }
  if (n.flags.includes('script')) {
    add(ctx, n, {
      rule: 'es-script',
      severity: 'warn',
      title: `Script ${n.kind === 'es-agg' ? 'in aggregation' : 'query'}${n.value ? `: ${n.value.slice(0, 60)}` : ''}`,
      explanation: 'Scripts run per document and cannot use the inverted index. They are often the slowest part of a search.',
      fix: 'Precompute the value at index time (ingest pipeline or runtime-to-indexed field), then filter with a term/range query on it.',
    })
  }
}

function esDslRules(ctx: Ctx) {
  const from = Number(ctx.root.details.from ?? 0)
  const size = Number(ctx.root.details.size ?? 10)
  if (from + size > LIMITS.esMaxResultWindow) {
    add(ctx, ctx.root, {
      rule: 'es-deep-pagination',
      severity: 'critical',
      title: `from + size = ${fmt(from + size)} exceeds max_result_window (${fmt(LIMITS.esMaxResultWindow)})`,
      explanation: 'Every shard must collect and sort from + size hits, and the coordinating node merges shards × (from + size). Past 10,000 the request is rejected by default.',
      fix: 'Use search_after with a point-in-time (PIT) for deep paging, or the scroll API for exports.',
    })
  } else if (from >= LIMITS.esDeepFrom) {
    add(ctx, ctx.root, {
      rule: 'es-deep-pagination',
      severity: 'warn',
      title: `Deep pagination (from ${fmt(from)})`,
      explanation: 'Each shard collects and sorts from + size documents just to throw most away. Cost grows with every page.',
      fix: 'Switch to search_after with a point-in-time (PIT) and a tiebreaker sort field.',
    })
  }

  walk(ctx.root, (n, parent) => {
    if (n.kind === 'es-leaf') {
      esCommonQueryRules(ctx, n)
      if (n.flags.includes('scoring') && EXACT_QUERY_TYPES.has(n.op)) {
        add(ctx, n, {
          rule: 'es-scoring-should-filter',
          severity: n.op === 'range' ? 'warn' : 'info',
          title: `"${n.op}" on "${n.field ?? '?'}" is scored; move it to filter`,
          explanation: `Exact ${n.op} matches don't need relevance scores. In a scoring clause (${parent?.op ?? 'query'}) Elasticsearch computes scores it never uses and can't cache the clause.`,
          fix: 'Put it under bool.filter (or bool.must_not). Filter clauses skip scoring and are cached in the node query cache.',
        })
      }
    }
    if (n.kind === 'es-bool' && n.flags.includes('script')) esCommonQueryRules(ctx, n)

    if (n.kind === 'es-agg') {
      const type = String(n.details.type ?? '')
      const aggSize = Number(n.details.size ?? 10)
      if (type === 'terms' || type === 'significant_terms' || type === 'multi_terms') {
        const parentIsBucket = parent?.kind === 'es-agg' && /terms|histogram/.test(String(parent.details.type ?? ''))
        // "user_id.keyword" is the keyword sub-field of user_id: judge it by the base name.
        const baseField = n.field?.replace(/\.(keyword|raw)$/i, '')
        if (aggSize >= LIMITS.esTermsSizeWarn || (baseField && HIGH_CARDINALITY_FIELD.test(baseField))) {
          add(ctx, n, {
            rule: 'es-high-cardinality-terms',
            severity: aggSize >= LIMITS.esTermsSizeCritical ? 'critical' : 'warn',
            title: `High-cardinality terms agg ${n.label ?? ''}`.trim(),
            explanation: `Building ${fmt(aggSize)} buckets${n.field ? ` on "${n.field}"` : ''} means global ordinals for every unique value and lots of memory per shard; per-shard results are also over-fetched (shard_size).`,
            fix: 'Use a composite aggregation to page through buckets, a cardinality agg if you only need the count, or lower size. Set eager_global_ordinals on the field if it is queried constantly.',
          })
        } else if (parentIsBucket) {
          add(ctx, n, {
            rule: 'es-nested-terms',
            severity: 'info',
            title: `Nested terms aggregation ${n.label ?? ''}`.trim(),
            explanation: 'Each parent bucket builds its own child buckets, so bucket count multiplies with depth.',
            fix: 'Use collect_mode: breadth_first, keep sizes small, or switch to a composite aggregation.',
          })
        }
      }
      if (n.flags.includes('script')) esCommonQueryRules(ctx, n)
    }
  })
}



function esProfileRules(ctx: Ctx) {
  for (const shard of ctx.root.children) {
    const total = shard.metric
    walk(shard, (n) => {
      if (n.kind === 'es-leaf' || n.kind === 'es-bool' || n.kind === 'es-agg') esCommonQueryRules(ctx, n)

      // Expensive node dominating the shard. Only leaves (or nodes whose own time dominates) to avoid flagging every ancestor.
      if ((n.kind === 'es-leaf' || n.kind === 'es-agg' || n.kind === 'es-bool') && total > 0) {
        const own = n.children.length ? n.selfMetric : n.metric
        const share = own / total
        if (share >= LIMITS.esDominantShare && own >= LIMITS.esDominantMinMs) {
          add(ctx, n, {
            rule: 'es-dominant-node',
            severity: own >= LIMITS.esDominantCriticalMs ? 'critical' : 'warn',
            title: `${n.op} takes ${Math.round(share * 100)}% of shard time (${own.toFixed(1)} ms)`,
            explanation: `On ${shard.label ?? 'this shard'}, this single ${n.kind === 'es-agg' ? 'aggregator' : 'query'} accounts for most of the time${n.label ? `: ${n.label}` : ''}. Check its breakdown in the details panel (build_scorer, next_doc, collect...).`,
            fix:
              n.kind === 'es-agg'
                ? 'Reduce bucket count, aggregate on a keyword field with eager_global_ordinals, or narrow the query so fewer documents are collected.'
                : 'Make this clause cheaper (exact term/range in filter context, no leading wildcards or scripts), or run it on fewer documents by filtering first.',
          })
        }
      }

      if (n.kind === 'es-agg') {
        const debug = (n.details.debug ?? {}) as Record<string, unknown>
        // (segments_with_multi_valued_ords is a segment count, not a bucket count.)
        const buckets = Number(debug.total_buckets ?? debug.built_buckets ?? 0)
        if (buckets >= LIMITS.esBucketsWarn) {
          add(ctx, n, {
            rule: 'es-high-cardinality-terms',
            severity: 'warn',
            title: `Aggregation built ${fmt(buckets)} buckets`,
            explanation: 'Very high bucket counts cost memory and time on every shard and on the coordinating node.',
            fix: 'Page with a composite aggregation, lower size / shard_size, or use cardinality if you only need a count.',
          })
        }
      }
    })
  }
}

/** Runs every rule for the format and returns warnings sorted by severity. */
export function runRules(format: PlanFormat, root: PlanNode): PlanWarning[] {
  const ctx: Ctx = { format, root, out: [] }
  if (format === 'es-dsl') esDslRules(ctx)
  else if (format === 'es-profile') esProfileRules(ctx)
  else if (format === 'pg-text' || format === 'pg-json') postgresRules(root, (node, w) => add(ctx, node, w))
  else mysqlRules(ctx)
  const rank: Record<Severity, number> = { critical: 0, warn: 1, info: 2 }
  return ctx.out.sort((a, b) => rank[a.severity] - rank[b.severity])
}
