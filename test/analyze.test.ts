import { describe, expect, it } from 'vitest'
import { analyze, detectFormat } from '../shared/analyze'
import { walk } from '../shared/node'
import { readExplainRows } from '../shared/parsers/mysql-table'
import { SAMPLES } from '../shared/samples'
import type { PlanNode } from '../shared/types'

const rules = (input: string, fmt?: Parameters<typeof analyze>[1]) => analyze(input, fmt).warnings.map((w) => w.rule)
const find = (root: PlanNode, pred: (n: PlanNode) => boolean) => {
  let hit: PlanNode | undefined
  walk(root, (n) => {
    if (!hit && pred(n)) hit = n
  })
  return hit
}

describe('built-in samples', () => {
  for (const s of SAMPLES) {
    it(`${s.id}: detects ${s.format}, parses, and raises the expected warnings`, () => {
      expect(detectFormat(s.input)).toBe(s.format)
      const r = analyze(s.input)
      expect(r.format).toBe(s.format)
      expect(r.nodeCount).toBeGreaterThan(1)
      expect(r.maxMetric).toBeGreaterThan(0)
      const got = new Set(r.warnings.map((w) => w.rule))
      for (const rule of s.expect) expect(got, `missing ${rule}`).toContain(rule)
      if (s.expect.length === 0) expect(r.warnings.filter((w) => w.severity !== 'info')).toEqual([])
      // Every warning points at a node that carries it.
      for (const w of r.warnings) {
        if (!w.nodeId) continue
        const node = find(r.root, (n) => n.id === w.nodeId)
        expect(node?.warnings).toContain(w.id)
      }
    })
  }
})

describe('MySQL FORMAT=JSON', () => {
  const r = analyze(SAMPLES[0].input)
  it('builds select → order by → group by → nested loop → tables', () => {
    expect(r.root.op).toBe('Select #1')
    const loop = find(r.root, (n) => n.op === 'Nested loop')!
    expect(loop.children.map((c) => c.table)).toEqual(['o', 'c', 'oi'])
    expect(loop.children[0].accessType).toBe('ALL')
    expect(loop.children[0].rows).toBe(248110)
  })
  it('marks the hot path through the most expensive child', () => {
    const hot: string[] = []
    walk(r.root, (n) => {
      if (n.hot) hot.push(n.op)
    })
    expect(hot[0]).toBe('Select #1')
    expect(hot).toContain('Nested loop')
  })
  it('classifies the full scan as critical (>100K rows)', () => {
    expect(r.warnings.find((w) => w.rule === 'full-table-scan')?.severity).toBe('critical')
  })
  it('reports possible_keys present but key NULL on a non-ALL access', () => {
    const plan = JSON.stringify({
      query_block: {
        select_id: 1,
        table: { table_name: 't', access_type: 'index', possible_keys: ['idx_a'], rows_examined_per_scan: 10, cost_info: { read_cost: '1', eval_cost: '1' } },
      },
    })
    expect(rules(plan)).toContain('unused-index')
  })
  it('flags dependent attached subqueries', () => {
    const plan = JSON.stringify({
      query_block: {
        select_id: 1,
        table: {
          table_name: 'c',
          access_type: 'ALL',
          rows_examined_per_scan: 50,
          attached_subqueries: [{ dependent: true, cacheable: false, query_block: { select_id: 2, table: { table_name: 'o', access_type: 'ref', key: 'idx', rows_examined_per_scan: 3 } } }],
        },
      },
    })
    expect(rules(plan)).toContain('dependent-subquery')
  })
  it('accepts JSON wrapped in the mysql CLI box', () => {
    const boxed = `+---------+\n| EXPLAIN |\n+---------+\n| ${SAMPLES[0].input} |\n+---------+\n1 row in set (0.00 sec)`
    expect(detectFormat(boxed)).toBe('mysql-json')
    expect(analyze(boxed).root.op).toBe('Select #1')
  })
  it('parses the MySQL 8.3+ v2 JSON shape', () => {
    const v2 = JSON.stringify({
      query: 'select ...',
      operation: 'Nested loop inner join',
      estimated_rows: 10,
      estimated_total_cost: 50,
      inputs: [
        { operation: 'Table scan on o', table_name: 'o', access_type: 'table', estimated_rows: 50000, estimated_total_cost: 40 },
        { operation: 'Index lookup on c using PRIMARY (id=o.cid)', table_name: 'c', index_name: 'PRIMARY', estimated_rows: 1, estimated_total_cost: 10 },
      ],
    })
    const r2 = analyze(v2)
    expect(r2.format).toBe('mysql-json')
    expect(r2.root.children[0].kind).toBe('full-scan')
    expect(r2.warnings.map((w) => w.rule)).toContain('full-table-scan')
  })
})

describe('MySQL EXPLAIN ANALYZE / TREE', () => {
  const r = analyze(SAMPLES[2].input)
  it('nests by indentation and reads actual timings', () => {
    expect(r.root.op).toBe('Limit')
    expect(r.metricLabel).toBe('actual time')
    const li = find(r.root, (n) => n.table === 'li')!
    expect(li.index).toBe('idx_line_items_order')
    expect(li.loops).toBe(131402)
    expect(li.kind).toBe('index-lookup')
  })
  it('rates a 105x underestimate as critical', () => {
    const w = r.warnings.filter((x) => x.rule === 'bad-estimate')
    expect(w.some((x) => x.severity === 'critical')).toBe(true)
  })
  it('does not flag the internal <temporary> table scan', () => {
    const tmp = find(r.root, (n) => n.table === '<temporary>')!
    expect(r.warnings.some((w) => w.nodeId === tmp.id && w.rule === 'full-table-scan')).toBe(false)
  })
  it('the hottest node is the inner index lookup (time × loops)', () => {
    const hottest = find(r.root, (n) => n.id === r.hottestNodeId)!
    expect(hottest.table).toBe('li')
  })
  it('handles plain FORMAT=TREE (no actual times) and dependent subqueries', () => {
    const tree = `-> Filter: (exists(select #2))  (cost=5230 rows=52310)
    -> Table scan on c  (cost=5230 rows=52310)
    -> Select #2 (subquery in condition; dependent)
        -> Limit: 1 row(s)  (cost=0.35 rows=1)
            -> Index lookup on o using idx_orders_customer (customer_id=c.id)  (cost=0.35 rows=3)`
    const r2 = analyze(tree)
    expect(r2.format).toBe('mysql-tree')
    expect(r2.metricLabel).toBe('cost')
    const rs = r2.warnings.map((w) => w.rule)
    expect(rs).toContain('dependent-subquery')
    expect(rs).toContain('full-table-scan')
  })
  it('flags a nested loop that table-scans the inner side', () => {
    const tree = `-> Nested loop inner join  (cost=9e6 rows=5000)
    -> Table scan on a  (cost=500 rows=5000)
    -> Filter: (b.a_id = a.id)  (cost=900 rows=1)
        -> Table scan on b  (cost=900 rows=9000)`
    expect(rules(tree)).toContain('nested-loop-scan')
  })
  it('strips the mysql CLI box', () => {
    const boxed = `+-----------+\n| EXPLAIN   |\n+-----------+\n| -> Table scan on t  (cost=100 rows=5000)\n |\n+-----------+`
    expect(analyze(boxed).root.table).toBe('t')
  })
})

describe('MySQL tabular EXPLAIN', () => {
  it('does not treat repeated tab-delimited column headings as plan rows', () => {
    const header = 'id\tselect_type\ttable\ttype\trows\tExtra'
    const text = [header, '1\tSIMPLE\tusers\tref\t10\t', header.toUpperCase(), '1\tSIMPLE\torders\tref\t20\t'].join('\r\n')
    expect(readExplainRows(text).map((row) => [row.table, row.extra])).toEqual([['users', null], ['orders', null]])
    expect(analyze(text).root.children[0].children.map((node) => node.table)).toEqual(['users', 'orders'])
  })
  it('reads grid, tab-separated and \\G output', () => {
    expect(readExplainRows(SAMPLES[1].input)).toHaveLength(3)
    const tsv = 'id\tselect_type\ttable\ttype\tpossible_keys\tkey\trows\tExtra\n1\tSIMPLE\tt\tALL\tNULL\tNULL\t90000\tUsing where'
    expect(detectFormat(tsv)).toBe('mysql-table')
    expect(rules(tsv)).toContain('full-table-scan')
    const vertical = `*************************** 1. row ***************************
           id: 1
  select_type: SIMPLE
        table: t
         type: ALL
possible_keys: NULL
          key: NULL
         rows: 2000
        Extra: Using where; Using filesort`
    expect(detectFormat(vertical)).toBe('mysql-table')
    expect(rules(vertical)).toEqual(expect.arrayContaining(['full-table-scan', 'filesort']))
  })
  it('wires derived tables to the select that produces them', () => {
    const t = `| id | select_type | table      | type | possible_keys | key  | rows | Extra           |
| 1  | PRIMARY     | <derived2> | ALL  | NULL          | NULL | 100  | NULL            |
| 2  | DERIVED     | o          | ALL  | NULL          | NULL | 5000 | Using temporary |`
    const r = analyze(t)
    const derived = find(r.root, (n) => n.table === '<derived2>')!
    expect(derived.children[0].op).toBe('Select #2')
  })
  it('flags a nested loop where the inner table is scanned for many outer rows', () => {
    const t = `| id | select_type | table | type | possible_keys | key  | rows  | filtered | Extra |
| 1  | SIMPLE      | a     | ALL  | NULL          | NULL | 20000 | 100.00   | NULL  |
| 1  | SIMPLE      | b     | ALL  | NULL          | NULL | 300   | 10.00    | Using where |`
    expect(rules(t)).toContain('nested-loop-scan')
  })
  it('well-indexed sample has no warnings', () => {
    expect(analyze(SAMPLES[1].input).warnings).toEqual([])
  })
})

describe('Elasticsearch DSL', () => {
  const r = analyze(SAMPLES[4].input)
  it('renders bool clauses with scoring context', () => {
    const bool = find(r.root, (n) => n.op === 'bool')!
    expect(bool.children.map((c) => c.op)).toEqual(['must', 'should', 'filter', 'must_not'])
    const filterTerms = find(r.root, (n) => n.op === 'terms')!
    expect(filterTerms.flags).toContain('non-scoring')
  })
  it('critical for from+size past 10,000', () => {
    expect(r.warnings.find((w) => w.rule === 'es-deep-pagination')?.severity).toBe('critical')
  })
  it('does not ask to move clauses already in filter', () => {
    const scoringWarnings = r.warnings.filter((w) => w.rule === 'es-scoring-should-filter')
    expect(scoringWarnings).toHaveLength(2) // term + range in must
  })
  it('detects regexp, scripts, query_string leading wildcards and bare queries', () => {
    const q = JSON.stringify({
      bool: {
        filter: [
          { regexp: { 'host.name': 'web-[0-9]+' } },
          { script: { script: { source: "doc['a'].value > doc['b'].value" } } },
          { query_string: { query: 'path:*admin*', default_field: 'path' } },
        ],
      },
    })
    expect(detectFormat(q)).toBe('es-dsl')
    expect(rules(q)).toEqual(expect.arrayContaining(['es-regexp', 'es-script', 'es-leading-wildcard']))
  })
  it('handles nested queries and nested terms aggs', () => {
    const q = JSON.stringify({
      query: { nested: { path: 'items', query: { term: { 'items.sku': 'A1' } } } },
      aggs: { by_country: { terms: { field: 'country' }, aggs: { by_city: { terms: { field: 'city' } } } } },
    })
    const r2 = analyze(q)
    expect(find(r2.root, (n) => n.op === 'nested')?.children[0].op).toBe('term')
    expect(r2.warnings.map((w) => w.rule)).toContain('es-nested-terms')
  })
})

describe('Elasticsearch profile', () => {
  const r = analyze(SAMPLES[5].input)
  it('builds shards → search → query tree with ms timings', () => {
    expect(r.root.children).toHaveLength(2)
    expect(r.metricUnit).toBe('ms')
    const wc = find(r.root, (n) => n.op === 'MultiTermQueryConstantScoreBlendedWrapper')!
    expect(wc.timeMs).toBeCloseTo(321.884, 2)
  })
  it('only flags the wildcard leaf, not its BooleanQuery parent', () => {
    const bool = find(r.root, (n) => n.op === 'BooleanQuery')!
    expect(bool.warnings).toEqual([])
  })
  it('dominant node is critical on shard 0', () => {
    expect(r.warnings.find((w) => w.rule === 'es-dominant-node')?.severity).toBe('critical')
  })
})

describe('detection and errors', () => {
  it('returns null for unknown input and throws a readable error', () => {
    expect(detectFormat('hello world')).toBeNull()
    expect(() => analyze('hello world')).toThrow(/Could not recognise/)
    expect(() => analyze('   ')).toThrow(/Paste/)
  })
  it('manual override wins over detection', () => {
    expect(() => analyze(SAMPLES[4].input, 'mysql-json')).toThrow(/query_block/)
  })
  it('rejects input over 200 KB', () => {
    expect(() => analyze('x'.repeat(201 * 1024))).toThrow(/200 KB/)
  })
})

describe('hostile and real-world pastes', () => {
  it('does not crash on circular <derivedN> references in a tabular EXPLAIN', () => {
    const t = '| id | select_type | table | type | rows |\n| 1 | PRIMARY | <derived2> | ALL | 10 |\n| 2 | DERIVED | <derived1> | ALL | 10 |'
    const r = analyze(t)
    expect(r.format).toBe('mysql-table')
    expect(r.nodeCount).toBe(4)
  })
  it('turns absurdly deep nesting into a readable ParseError instead of a stack overflow', () => {
    const n = 5000
    const deep = '{"operation":"Filter: x","inputs":['.repeat(n) + '{"operation":"Table scan on t"}' + ']}'.repeat(n)
    expect(() => analyze(deep)).toThrow(/nested too deeply|levels deep/)
    const medium = '{"operation":"Filter: x","inputs":['.repeat(300) + '{"operation":"Table scan on t"}' + ']}'.repeat(300)
    expect(() => analyze(medium)).toThrow(/levels deep/)
  })
  it('says when JSON looks truncated', () => {
    expect(() => analyze('{"query_block": {"select_id": 1, "table": {"table_name": "t"')).toThrow(/truncated/)
  })
  it('flags terms aggs on the .keyword sub-field of an id-like field', () => {
    expect(rules('{"size":0,"aggs":{"u":{"terms":{"field":"user_id.keyword"}}}}')).toContain('es-high-cardinality-terms')
    expect(rules('{"size":0,"aggs":{"s":{"terms":{"field":"status.keyword"}}}}')).not.toContain('es-high-cardinality-terms')
  })
  it('does not treat segments_with_multi_valued_ords as a bucket count', () => {
    const p = { took: 1, profile: { shards: [{ id: 's', searches: [], aggregations: [{ type: 'GlobalOrdinalsStringTermsAggregator', description: 'by_user', time_in_nanos: 10, debug: { segments_with_multi_valued_ords: 20000 } }] }] } }
    expect(rules(JSON.stringify(p))).not.toContain('es-high-cardinality-terms')
  })
})
