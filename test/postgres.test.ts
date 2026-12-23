import { describe, expect, it } from 'vitest'
import { analyze, detectFormat } from '../shared/analyze'
import { comparePlans } from '../shared/compare'
import { walk } from '../shared/node'
import { SAMPLES } from '../shared/samples'
import type { AnalyzeResult, PlanNode } from '../shared/types'

const sample = (id: string) => SAMPLES.find((s) => s.id === id)!.input
const nodes = (r: AnalyzeResult) => {
  const all: PlanNode[] = []
  walk(r.root, (n) => all.push(n))
  return all
}
const node = (r: AnalyzeResult, op: string) => nodes(r).find((n) => n.op === op)!
const rules = (r: AnalyzeResult) => r.warnings.map((w) => w.rule)

describe('PostgreSQL text', () => {
  const r = analyze(sample('pg-parallel-seq-scan'))

  it('reads the tree, tables and per-node facts', () => {
    expect(nodes(r).map((n) => n.op)).toEqual(['Sort', 'Hash Join', 'Gather', 'Parallel Seq Scan', 'Hash', 'Seq Scan'])
    const scan = node(r, 'Parallel Seq Scan')
    expect(scan).toMatchObject({ table: 'orders', kind: 'full-scan', rows: 2083, actualRows: 59102, loops: 2, cost: 22170.8 })
    expect(scan.details).toMatchObject({ Alias: 'o', 'Rows Removed by Filter': 540898 })
    expect(r.root.details).toMatchObject({ 'Planning Time': 0.418, 'Execution Time': 652.19, 'Sort Space Used': 9864 })
    expect(r.formatLabel).toBe('PostgreSQL EXPLAIN (analyzed)')
  })

  it('keeps the measured total and averages parallel workers', () => {
    expect(r.maxMetric).toBeCloseTo(641.377)
    expect(node(r, 'Parallel Seq Scan').metric).toBeCloseTo(402.733)
  })

  it('counts rows removed by the filter and blames only the source of a bad estimate', () => {
    expect(r.warnings.find((w) => w.rule === 'pg-seq-scan')?.title).toContain('1.2M rows')
    expect(rules(r).filter((x) => x === 'pg-bad-estimate')).toHaveLength(1)
    expect(node(r, 'Parallel Seq Scan').warnings).toHaveLength(2)
  })

  it('does not complain about a scan that needs most of the table', () => {
    const plan = 'Seq Scan on orders  (cost=0.00..18334.00 rows=900000 width=97) (actual time=0.01..70.1 rows=900000 loops=1)\n  Filter: (total > 0)\n  Rows Removed by Filter: 100000'
    expect(rules(analyze(plan))).toEqual([])
  })

  it('reads estimates only, COSTS OFF, and quoted client output', () => {
    const plain = analyze('Seq Scan on "Order Items" oi  (cost=0.00..9000.00 rows=10 width=8)\n  Filter: (sku = \'A: 1  Batches: 9\'::text)')
    expect(plain).toMatchObject({ format: 'pg-text', metricLabel: 'cost' })
    expect(plain.root.table).toBe('Order Items')
    expect(plain.root.details).not.toHaveProperty('HashAgg Batches')
    expect(rules(plain)).toEqual(['pg-seq-scan'])

    const bare = analyze('Hash Join\n  Hash Cond: (a.id = b.id)\n  ->  Seq Scan on a\n  ->  Hash\n        ->  Seq Scan on public.b')
    expect(nodes(bare).map((n) => n.table)).toEqual([undefined, 'a', undefined, 'b'])

    const quoted = analyze('"Index Scan using ""Idx A"" on t  (cost=0.42..8.44 rows=1 width=8)"\n"  Index Cond: (id = 1)"')
    expect(quoted.root).toMatchObject({ op: 'Index Scan', index: 'Idx A', table: 't', kind: 'index-lookup' })
  })

  it('reads COSTS OFF measurements without timing', () => {
    const r2 = analyze('Seq Scan on t (actual rows=3 loops=1)\n  Filter: (a = 1)\n  Rows Removed by Filter: 5')
    expect(r2.root).toMatchObject({ actualRows: 3, table: 't' })
    expect(r2.metricUnit).toBe('')
  })

  it('still sends MySQL trees to the MySQL parser', () => {
    expect(detectFormat('-> Inner hash join (a.id = b.id)  (cost=10 rows=2)\n    -> Table scan on a  (cost=1 rows=2)')).toBe('mysql-tree')
    expect(detectFormat('-> Index scan on t using idx  (cost=10 rows=2)')).toBe('mysql-tree')
  })

  it('attaches CTEs and subplans without counting CTE time twice', () => {
    const r2 = analyze(`Nested Loop  (cost=100.00..200.00 rows=10 width=8) (actual time=80.0..100.0 rows=10 loops=1)
  CTE recent
    ->  Seq Scan on events  (cost=0.00..90.00 rows=10 width=8) (actual time=0.1..80.0 rows=10 loops=1)
  ->  CTE Scan on recent r  (cost=0.00..1.00 rows=10 width=8) (actual time=0.1..85.0 rows=10 loops=1)
  ->  Index Scan using users_pkey on users u  (cost=0.29..8.30 rows=1 width=8) (actual time=0.9..1.0 rows=1 loops=10)
        Index Cond: (id = r.user_id)
Planning Time: 0.1 ms`)
    expect(node(r2, 'Seq Scan').label).toContain('CTE recent')
    expect(node(r2, 'Seq Scan').metric).toBeCloseTo(80)
    expect(node(r2, 'CTE Scan').metric).toBeCloseTo(5)
    expect(node(r2, 'Index Scan').metric).toBeCloseTo(10)
    expect(r2.maxMetric).toBeCloseTo(100)
  })

  it('flags nested loops that rescan a table once, not twice', () => {
    const r2 = analyze(`Nested Loop  (cost=0.00..90000.00 rows=5000 width=8) (actual time=0.1..900.0 rows=5000 loops=1)
  ->  Index Scan using a_pkey on a  (cost=0.29..50.00 rows=5000 width=8) (actual time=0.1..2.0 rows=5000 loops=1)
        Index Cond: (id > 0)
  ->  Seq Scan on b  (cost=0.00..18.00 rows=1 width=8) (actual time=0.05..0.17 rows=1 loops=5000)
        Filter: (a_id = a.id)
        Rows Removed by Filter: 999`)
    expect(rules(r2)).toEqual(['pg-nested-loop-scan'])
  })

  it('reports memory, vacuum and JIT problems, and ignores branches that never ran', () => {
    const r2 = analyze(`HashAggregate  (cost=1.00..2.00 rows=5000 width=8) (actual time=300.0..400.0 rows=5000 loops=1)
  Group Key: t.a
  Planned Partitions: 4  Batches: 5  Memory Usage: 4145kB  Disk Usage: 20480kB
  ->  Hash Join  (cost=1.00..2.00 rows=5000 width=8) (actual time=1.0..200.0 rows=5000 loops=1)
        Hash Cond: (t.a = u.a)
        ->  Index Only Scan using t_a on t  (cost=0.29..5.00 rows=5000 width=8) (actual time=0.1..50.0 rows=5000 loops=1)
              Heap Fetches: 5000
        ->  Hash  (cost=1.00..1.00 rows=5000 width=8) (actual time=90.0..90.0 rows=5000 loops=1)
              Buckets: 1024 (originally 1024)  Batches: 8 (originally 1)  Memory Usage: 4000kB
              ->  Bitmap Heap Scan on u  (cost=1.00..1.00 rows=5000 width=8) (actual time=1.0..80.0 rows=5000 loops=1)
                    Heap Blocks: exact=10 lossy=2500
                    ->  Bitmap Index Scan on u_a  (cost=0.00..1.00 rows=5000 width=0) (actual time=1.0..1.0 rows=5000 loops=1)
                          Index Cond: (a > 1)
        ->  Seq Scan on v  (cost=0.00..90000.00 rows=900000 width=8) (never executed)
              Filter: (a = 1)
Planning Time: 1.0 ms
JIT:
  Functions: 10
  Timing: Generation 1.0 ms, Inlining 50.0 ms, Optimization 50.0 ms, Emission 49.0 ms, Total 150.0 ms
Execution Time: 410.0 ms`)
    expect(rules(r2).sort()).toEqual(['pg-hash-spill', 'pg-hash-spill', 'pg-heap-fetches', 'pg-jit', 'pg-lossy-bitmap'])
    expect(node(r2, 'Bitmap Heap Scan').index).toBe('u_a')
  })

  it('accepts early stops under a LIMIT', () => {
    const r2 = analyze(`Limit  (cost=0.29..1.00 rows=10 width=8) (actual time=0.1..0.2 rows=10 loops=1)
  ->  Index Scan using t_a on t  (cost=0.29..9000.00 rows=90000 width=8) (actual time=0.1..0.2 rows=10 loops=1)`)
    expect(rules(r2)).toEqual([])
    expect(r2.maxMetric).toBeCloseTo(0.2)
  })
})

describe('PostgreSQL JSON', () => {
  const input = sample('pg-correlated-subquery')

  it('multiplies per-loop times and marks the correlated subquery', () => {
    const r = analyze(input)
    expect(node(r, 'Aggregate').metric).toBeCloseTo(3110)
    expect(r.warnings.find((w) => w.rule === 'pg-correlated-subplan')?.severity).toBe('critical')
  })

  it('reads psql output with a + at the end of each line', () => {
    const psql = `  QUERY PLAN\n-------------\n${input.split('\n').map((l) => ` ${l.padEnd(60)}+`).join('\n').replace(/\+$/, '')}\n(1 row)\n`
    expect(detectFormat(psql)).toBe('pg-json')
    expect(analyze(psql).root.table).toBe('customers')
  })

  it('names joins and aggregates like the text format', () => {
    const base = { 'Total Cost': 10, 'Plan Rows': 1 }
    const plan = { Plan: { ...base, 'Node Type': 'Aggregate', Strategy: 'Hashed', 'Partial Mode': 'Finalize', Plans: [{ ...base, 'Node Type': 'Hash Join', 'Join Type': 'Left' }] } }
    expect(nodes(analyze(JSON.stringify([plan]))).map((n) => n.op)).toEqual(['Finalize HashAggregate', 'Hash Left Join'])
  })

  it('explains a wrong manual choice', () => {
    expect(() => analyze('{"query":{"match_all":{}}}', 'pg-json')).toThrow(/PostgreSQL/)
    expect(() => analyze('hello', 'pg-text')).toThrow(/PostgreSQL/)
  })
})

it('pairs a PostgreSQL scan with the index that replaces it', () => {
  const before = analyze('Seq Scan on orders o  (cost=0.00..9000.00 rows=10 width=8) (actual time=0.1..90.0 rows=10 loops=1)\n  Filter: (id = 1)\n  Rows Removed by Filter: 500000')
  const after = analyze('Index Scan using orders_x on orders o  (cost=0.42..8.44 rows=10 width=8) (actual time=0.01..0.05 rows=10 loops=1)\n  Index Cond: (id = 1)')
  const c = comparePlans(before, after)
  expect(c.operations).toHaveLength(1)
  expect(c.operations[0].time?.delta).toBeCloseTo(-89.95)
  expect(c.warnings.resolved).toHaveLength(1)
})
