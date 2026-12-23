import type { PlanFormat } from './types'

export interface Sample {
  id: string
  title: string
  blurb: string
  format: PlanFormat
  input: string
  /** Rule ids the sample is expected to trigger (checked by the tests). */
  expect: string[]
}

const json = (v: unknown) => JSON.stringify(v, null, 2)

const breakdown = (scale: number) => ({
  set_min_competitive_score_count: 0,
  match_count: 0,
  shallow_advance_count: 0,
  set_min_competitive_score: 0,
  next_doc: Math.round(scale * 0.62),
  match: 0,
  next_doc_count: Math.round(scale / 9000),
  score_count: 0,
  compute_max_score_count: 0,
  compute_max_score: 0,
  advance: Math.round(scale * 0.04),
  advance_count: 12,
  count_weight_count: 0,
  score: 0,
  build_scorer_count: 28,
  create_weight: Math.round(scale * 0.01),
  shallow_advance: 0,
  count_weight: 0,
  create_weight_count: 1,
  build_scorer: Math.round(scale * 0.33),
})

export const SAMPLES: Sample[] = [
  {
    id: 'mysql-slow-join',
    title: 'Slow join with filesort',
    blurb: 'MySQL FORMAT=JSON · full scan on orders, GROUP BY + ORDER BY on a temp table',
    format: 'mysql-json',
    expect: ['full-table-scan', 'filesort', 'temporary-table'],
    input: json({
      query_block: {
        select_id: 1,
        cost_info: { query_cost: '312877.45' },
        ordering_operation: {
          using_temporary_table: true,
          using_filesort: true,
          cost_info: { sort_cost: '24811.00' },
          grouping_operation: {
            using_filesort: false,
            nested_loop: [
              {
                table: {
                  table_name: 'o',
                  access_type: 'ALL',
                  possible_keys: ['idx_orders_customer'],
                  rows_examined_per_scan: 248110,
                  rows_produced_per_join: 24811,
                  filtered: '10.00',
                  cost_info: { read_cost: '22895.20', eval_cost: '2481.10', prefix_cost: '25376.30', data_read_per_join: '3M' },
                  used_columns: ['id', 'customer_id', 'status', 'total', 'created_at'],
                  attached_condition: "((`shop`.`o`.`status` = 'shipped') and (`shop`.`o`.`created_at` >= DATE'2026-01-01'))",
                },
              },
              {
                table: {
                  table_name: 'c',
                  access_type: 'eq_ref',
                  possible_keys: ['PRIMARY'],
                  key: 'PRIMARY',
                  used_key_parts: ['id'],
                  key_length: '4',
                  ref: ['shop.o.customer_id'],
                  rows_examined_per_scan: 1,
                  rows_produced_per_join: 24811,
                  filtered: '100.00',
                  cost_info: { read_cost: '6202.75', eval_cost: '2481.10', prefix_cost: '34060.15', data_read_per_join: '18M' },
                  used_columns: ['id', 'name', 'country'],
                },
              },
              {
                table: {
                  table_name: 'oi',
                  access_type: 'ref',
                  possible_keys: ['idx_order_items_order'],
                  key: 'idx_order_items_order',
                  used_key_parts: ['order_id'],
                  key_length: '4',
                  ref: ['shop.o.id'],
                  rows_examined_per_scan: 4,
                  rows_produced_per_join: 99244,
                  filtered: '100.00',
                  cost_info: { read_cost: '24811.00', eval_cost: '9924.40', prefix_cost: '68795.55', data_read_per_join: '6M' },
                  used_columns: ['order_id', 'quantity', 'unit_price'],
                },
              },
            ],
          },
        },
      },
    }),
  },
  {
    id: 'mysql-indexed-lookup',
    title: 'Well-indexed lookup',
    blurb: 'Classic tabular EXPLAIN · const / ref / eq_ref all the way down',
    format: 'mysql-table',
    expect: [],
    input: `+----+-------------+-------+------------+--------+-------------------------+-------------------------+---------+-------------------+------+----------+-----------------------+
| id | select_type | table | partitions | type   | possible_keys           | key                     | key_len | ref               | rows | filtered | Extra                 |
+----+-------------+-------+------------+--------+-------------------------+-------------------------+---------+-------------------+------+----------+-----------------------+
|  1 | SIMPLE      | u     | NULL       | const  | PRIMARY,uq_users_email  | uq_users_email          | 1022    | const             |    1 |   100.00 | NULL                  |
|  1 | SIMPLE      | o     | NULL       | ref    | idx_orders_user_created | idx_orders_user_created | 4       | const             |   12 |   100.00 | Backward index scan   |
|  1 | SIMPLE      | p     | NULL       | eq_ref | PRIMARY                 | PRIMARY                 | 4       | shop.o.product_id |    1 |   100.00 | NULL                  |
+----+-------------+-------+------------+--------+-------------------------+-------------------------+---------+-------------------+------+----------+-----------------------+
3 rows in set, 1 warning (0.00 sec)`,
  },
  {
    id: 'mysql-analyze-estimates',
    title: 'EXPLAIN ANALYZE, bad estimates',
    blurb: 'MySQL 8 tree · optimizer expected 1,250 rows and got 131K',
    format: 'mysql-tree',
    expect: ['bad-estimate', 'full-table-scan', 'filesort', 'temporary-table', 'nested-loop-large-outer'],
    input: `-> Limit: 20 row(s)  (cost=4120.55 rows=20) (actual time=2391.405..2391.409 rows=20 loops=1)
    -> Sort: revenue DESC, limit input to 20 row(s) per chunk  (cost=4120.55 rows=1250) (actual time=2391.403..2391.406 rows=20 loops=1)
        -> Table scan on <temporary>  (actual time=2386.002..2388.917 rows=8114 loops=1)
            -> Aggregate using temporary table  (actual time=2385.998..2385.998 rows=8114 loops=1)
                -> Nested loop inner join  (cost=2995.30 rows=1250) (actual time=0.412..2104.660 rows=492757 loops=1)
                    -> Filter: (o.created_at >= TIMESTAMP'2026-10-01 00:00:00')  (cost=1245.75 rows=1250) (actual time=0.301..118.502 rows=131402 loops=1)
                        -> Table scan on o  (cost=1245.75 rows=12480) (actual time=0.297..96.330 rows=389400 loops=1)
                    -> Index lookup on li using idx_line_items_order (order_id=o.id)  (cost=1.15 rows=1) (actual time=0.009..0.014 rows=3.75 loops=131402)
`,
  },
  {
    id: 'mysql-dependent-subquery',
    title: 'Correlated subquery',
    blurb: 'Classic tabular EXPLAIN · DEPENDENT SUBQUERY re-run per customer',
    format: 'mysql-table',
    expect: ['dependent-subquery', 'full-table-scan', 'filesort', 'temporary-table'],
    input: `+----+--------------------+-------+------------+------+---------------+------+---------+------+--------+----------+----------------------------------------------+
| id | select_type        | table | partitions | type | possible_keys | key  | key_len | ref  | rows   | filtered | Extra                                        |
+----+--------------------+-------+------------+------+---------------+------+---------+------+--------+----------+----------------------------------------------+
|  1 | PRIMARY            | c     | NULL       | ALL  | NULL          | NULL | NULL    | NULL |  52310 |    33.33 | Using where; Using temporary; Using filesort |
|  2 | DEPENDENT SUBQUERY | t     | NULL       | ALL  | NULL          | NULL | NULL    | NULL | 418877 |     1.00 | Using where                                  |
+----+--------------------+-------+------------+------+---------------+------+---------+------+--------+----------+----------------------------------------------+
2 rows in set, 2 warnings (0.01 sec)`,
  },
  {
    id: 'es-leading-wildcard',
    title: 'ES query with a leading wildcard',
    blurb: 'Elasticsearch DSL · *timeout* wildcard, scored filters, page 200, 5,000-bucket terms agg',
    format: 'es-dsl',
    expect: ['es-leading-wildcard', 'es-scoring-should-filter', 'es-deep-pagination', 'es-high-cardinality-terms'],
    input: json({
      from: 9980,
      size: 50,
      track_total_hits: true,
      sort: [{ '@timestamp': 'desc' }],
      query: {
        bool: {
          must: [
            { wildcard: { message: { value: '*timeout*' } } },
            { term: { 'service.name': 'checkout-api' } },
            { range: { '@timestamp': { gte: 'now-7d/d', lte: 'now' } } },
          ],
          should: [{ match: { 'error.type': 'UpstreamTimeout' } }],
          filter: [{ terms: { 'log.level': ['error', 'warn'] } }],
          must_not: [{ exists: { field: 'synthetic' } }],
        },
      },
      aggs: {
        by_user: {
          terms: { field: 'user.id', size: 5000 },
          aggs: { latency: { percentiles: { field: 'http.duration_ms', percents: [50, 95, 99] } } },
        },
        per_hour: { date_histogram: { field: '@timestamp', fixed_interval: '1h' } },
      },
    }),
  },
  {
    id: 'es-profile',
    title: 'ES profile output',
    blurb: 'Elasticsearch "profile": true · one wildcard clause eats 80% of the shard',
    format: 'es-profile',
    expect: ['es-leading-wildcard', 'es-dominant-node', 'es-high-cardinality-terms'],
    input: json({
      took: 412,
      timed_out: false,
      _shards: { total: 2, successful: 2, skipped: 0, failed: 0 },
      hits: { total: { value: 1843, relation: 'eq' }, max_score: null, hits: [] },
      profile: {
        shards: [
          {
            id: '[q2ZJ8m1lQ0i1k3gW6b0Xyw][logs-2026.11][0]',
            node_id: 'q2ZJ8m1lQ0i1k3gW6b0Xyw',
            shard_id: 0,
            index: 'logs-2026.11',
            cluster: '(local)',
            searches: [
              {
                query: [
                  {
                    type: 'BooleanQuery',
                    description: '+message:*timeout* #service.name:checkout-api #@timestamp:[1763251200000 TO 1763856000000]',
                    time_in_nanos: 338912455,
                    breakdown: breakdown(338912455),
                    children: [
                      {
                        type: 'MultiTermQueryConstantScoreBlendedWrapper',
                        description: 'message:*timeout*',
                        time_in_nanos: 321884019,
                        breakdown: breakdown(321884019),
                      },
                      {
                        type: 'TermQuery',
                        description: 'service.name:checkout-api',
                        time_in_nanos: 1204331,
                        breakdown: breakdown(1204331),
                      },
                      {
                        type: 'IndexOrDocValuesQuery',
                        description: '@timestamp:[1763251200000 TO 1763856000000]',
                        time_in_nanos: 9112840,
                        breakdown: breakdown(9112840),
                      },
                    ],
                  },
                ],
                rewrite_time: 51233,
                collector: [
                  {
                    name: 'QueryPhaseCollector',
                    reason: 'search_query_phase',
                    time_in_nanos: 12339012,
                    children: [{ name: 'TopFieldCollector', reason: 'search_top_hits', time_in_nanos: 4120933 }],
                  },
                ],
              },
            ],
            aggregations: [
              {
                type: 'GlobalOrdinalsStringTermsAggregator',
                description: 'by_user',
                time_in_nanos: 48210331,
                breakdown: {
                  reduce: 0,
                  build_aggregation: 9120443,
                  build_aggregation_count: 1,
                  initialize: 3021,
                  initialize_count: 1,
                  reduce_count: 0,
                  collect: 38901554,
                  collect_count: 1843,
                  post_collection: 185313,
                  post_collection_count: 1,
                },
                debug: {
                  total_buckets: 18422,
                  collection_strategy: 'dense',
                  result_strategy: 'terms',
                  has_filter: false,
                  segments_with_single_valued_ords: 14,
                  segments_with_multi_valued_ords: 0,
                },
              },
            ],
          },
          {
            id: '[q2ZJ8m1lQ0i1k3gW6b0Xyw][logs-2026.11][1]',
            node_id: 'q2ZJ8m1lQ0i1k3gW6b0Xyw',
            shard_id: 1,
            index: 'logs-2026.11',
            cluster: '(local)',
            searches: [
              {
                query: [
                  {
                    type: 'BooleanQuery',
                    description: '+message:*timeout* #service.name:checkout-api #@timestamp:[1763251200000 TO 1763856000000]',
                    time_in_nanos: 41201877,
                    breakdown: breakdown(41201877),
                    children: [
                      {
                        type: 'MultiTermQueryConstantScoreBlendedWrapper',
                        description: 'message:*timeout*',
                        time_in_nanos: 37740112,
                        breakdown: breakdown(37740112),
                      },
                      { type: 'TermQuery', description: 'service.name:checkout-api', time_in_nanos: 402118, breakdown: breakdown(402118) },
                      {
                        type: 'IndexOrDocValuesQuery',
                        description: '@timestamp:[1763251200000 TO 1763856000000]',
                        time_in_nanos: 2109554,
                        breakdown: breakdown(2109554),
                      },
                    ],
                  },
                ],
                rewrite_time: 38110,
                collector: [{ name: 'QueryPhaseCollector', reason: 'search_query_phase', time_in_nanos: 1904331 }],
              },
            ],
            aggregations: [
              {
                type: 'GlobalOrdinalsStringTermsAggregator',
                description: 'by_user',
                time_in_nanos: 5120339,
                breakdown: { collect: 4011220, build_aggregation: 1100003, initialize: 2100, reduce: 0, post_collection: 7016 },
                debug: { total_buckets: 2210, collection_strategy: 'dense', result_strategy: 'terms' },
              },
            ],
          },
        ],
      },
    }),
  },
  {
    id: 'pg-parallel-seq-scan',
    title: 'PostgreSQL scan and disk sort',
    blurb: 'EXPLAIN (ANALYZE) text · parallel scan drops most of 1.2M rows, then the join sorts on disk',
    format: 'pg-text',
    expect: ['pg-seq-scan', 'pg-sort-spill', 'pg-bad-estimate', 'pg-workers'],
    input: `                                                                 QUERY PLAN
---------------------------------------------------------------------------------------------------------------------------------------------
 Sort  (cost=24910.11..24922.61 rows=5000 width=72) (actual time=612.804..641.377 rows=118204 loops=1)
   Sort Key: o.created_at DESC
   Sort Method: external merge  Disk: 9864kB
   ->  Hash Join  (cost=1919.00..24602.92 rows=5000 width=72) (actual time=31.402..498.116 rows=118204 loops=1)
         Hash Cond: (o.customer_id = c.id)
         ->  Gather  (cost=1000.00..23670.80 rows=5000 width=48) (actual time=0.512..421.905 rows=118204 loops=1)
               Workers Planned: 2
               Workers Launched: 1
               ->  Parallel Seq Scan on orders o  (cost=0.00..22170.80 rows=2083 width=48) (actual time=0.061..402.733 rows=59102 loops=2)
                     Filter: ((status)::text = 'refunded'::text)
                     Rows Removed by Filter: 540898
         ->  Hash  (cost=669.00..669.00 rows=20000 width=32) (actual time=30.611..30.612 rows=20000 loops=1)
               Buckets: 32768  Batches: 1  Memory Usage: 1506kB
               ->  Seq Scan on customers c  (cost=0.00..669.00 rows=20000 width=32) (actual time=0.018..14.220 rows=20000 loops=1)
 Planning Time: 0.418 ms
 Execution Time: 652.190 ms
(16 rows)`,
  },
  {
    id: 'pg-correlated-subquery',
    title: 'PostgreSQL correlated subquery',
    blurb: 'EXPLAIN (ANALYZE, FORMAT JSON) · one ticket lookup per customer, each reading the whole table',
    format: 'pg-json',
    expect: ['pg-correlated-subplan', 'pg-seq-scan'],
    input: json([
      {
        Plan: {
          'Node Type': 'Seq Scan',
          'Parallel Aware': false,
          'Relation Name': 'customers',
          Alias: 'c',
          'Startup Cost': 0,
          'Total Cost': 2510444,
          'Plan Rows': 5000,
          'Plan Width': 44,
          'Actual Startup Time': 0.71,
          'Actual Total Time': 3120.408,
          'Actual Rows': 5000,
          'Actual Loops': 1,
          Plans: [
            {
              'Node Type': 'Aggregate',
              Strategy: 'Plain',
              'Partial Mode': 'Simple',
              'Parent Relationship': 'SubPlan',
              'Subplan Name': 'SubPlan 1',
              'Parallel Aware': false,
              'Startup Cost': 502.02,
              'Total Cost': 502.03,
              'Plan Rows': 1,
              'Plan Width': 8,
              'Actual Startup Time': 0.621,
              'Actual Total Time': 0.622,
              'Actual Rows': 1,
              'Actual Loops': 5000,
              Plans: [
                {
                  'Node Type': 'Seq Scan',
                  'Parent Relationship': 'Outer',
                  'Parallel Aware': false,
                  'Relation Name': 'tickets',
                  Alias: 't',
                  'Startup Cost': 0,
                  'Total Cost': 502,
                  'Plan Rows': 4,
                  'Plan Width': 0,
                  'Actual Startup Time': 0.19,
                  'Actual Total Time': 0.619,
                  'Actual Rows': 4,
                  'Actual Loops': 5000,
                  Filter: '(customer_id = c.id)',
                  'Rows Removed by Filter': 19996,
                },
              ],
            },
          ],
        },
        'Planning Time': 0.201,
        'Execution Time': 3121.77,
      },
    ]),
  },
]
