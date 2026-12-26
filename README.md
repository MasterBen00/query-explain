# Query Explain Visualizer

**Paste a query plan, see it as a readable tree with performance warnings.** Works with MySQL and PostgreSQL `EXPLAIN` output and Elasticsearch queries and profiles. Each node shows the operation, table and index, row counts and cost or time, with a bar relative to the whole plan. The hot path is highlighted, and clicking a node shows its raw details. A rules engine flags the usual problems with a plain-English explanation and a suggested fix.

Everything (Vue SPA + JSON API) ships as **one Cloudflare Worker**.

Open **Compare plans** to align equivalent operations in two plans and see added, resolved, and changed warnings. Estimated cost and measured time have separate deltas for matching formats. Both inputs stay in the browser.

## Supported inputs (auto-detected, manual override in the UI)

| Format | What you paste |
| ------ | -------------- |
| MySQL `EXPLAIN FORMAT=JSON` | Classic `query_block` / `nested_loop` / `ordering_operation` / `grouping_operation` / subqueries, plus the MySQL 8.3+ v2 (`operation` / `inputs`) shape. Pasting straight from the `mysql` CLI box works too. |
| MySQL `EXPLAIN ANALYZE` / `FORMAT=TREE` | The indented `-> Nested loop inner join (cost=… rows=…) (actual time=… rows=… loops=…)` text. |
| MySQL tabular `EXPLAIN` | The `\| id \| select_type \| table \| … \| Extra \|` grid, tab-separated output (`mysql -B`, GUI copy) or `\G` vertical output. Derived tables, subqueries and unions are wired to the selects that produce them. |
| PostgreSQL `EXPLAIN` / `EXPLAIN (ANALYZE, BUFFERS)` | The default text output, straight from `psql` or a GUI client. `COSTS OFF` and `TIMING OFF` work too. |
| PostgreSQL `EXPLAIN (FORMAT JSON)` | With or without `ANALYZE`, including `psql` output with `+` line endings. |
| Elasticsearch query DSL | A search body (`query`, `bool` must/should/filter/must_not, `nested`, `function_score`, `aggs`, `from`/`size`…) or a bare query. |
| Elasticsearch profile | A response from a `"profile": true` search: shards → searches → query tree / rewrite / collectors, plus the aggregations profile, timed in ms. |

## Warnings

| Rule | Severity |
| ---- | -------- |
| Full table scan (`type=ALL`) on ≥ 1K rows (critical ≥ 100K) | warn / critical |
| Full index scan on ≥ 50K rows | warn |
| `possible_keys` present but `key` NULL | warn |
| `Using filesort` (critical when sorting ≥ 100K rows) | warn / critical |
| `Using temporary` | warn |
| Row estimate vs. actual off by ≥ 10× (critical ≥ 100×), ANALYZE only | warn / critical |
| Nested loop table-scanning the inner side for ≥ 1K outer rows, or ≥ 100K outer rows overall | critical / warn |
| Dependent (correlated) subquery | warn / critical |
| PostgreSQL sequential scan that keeps ≤ 20% of ≥ 1K rows (critical ≥ 100K) | warn / critical |
| PostgreSQL index scan whose filter drops ≥ 10× the rows it keeps | warn / critical |
| PostgreSQL sort on disk, sort of ≥ 100K rows, hash spill, lossy bitmap | critical / warn |
| PostgreSQL index-only scan with many heap fetches, JIT ≥ 25% of the run time | warn |
| PostgreSQL correlated subquery (≥ 100 runs), nested loop repeating a sequential scan or ≥ 100K times | warn / critical |
| PostgreSQL row estimate off by ≥ 10×, reported only where the error starts | warn / critical |
| PostgreSQL parallel workers that did not start | info |
| ES leading wildcard (`*foo`, also in `query_string`) | critical |
| ES regexp, script queries / script aggs | warn |
| ES exact `term`/`terms`/`range`/`exists` in a scoring clause (should be `filter`) | info / warn |
| ES deep pagination: `from` ≥ 1,000, or `from + size` > 10,000 | warn / critical |
| ES high-cardinality `terms` agg (size ≥ 1,000 or an id-like field; profile: ≥ 10K buckets), nested terms | warn / info |
| ES profile: one query/aggregator ≥ 50% of shard time | warn / critical |

Thresholds live in `shared/rules.ts` (`LIMITS`) and `shared/rules-postgres.ts` (`PG_LIMITS`).

PostgreSQL reports time per loop. The bars multiply it by the number of loops and average it across parallel workers, so they are close to elapsed time but not exact.

## Stack

| Layer    | Tech |
| -------- | ---- |
| Frontend | Vue 3, vue-router, Vite, TypeScript, Tailwind CSS v4, self-hosted fonts (Fontsource) |
| API      | Hono on Cloudflare Workers (`worker/`) |
| Parsing  | Plain TypeScript in `shared/`, used by both the browser (instant feedback) and the Worker |
| Storage  | Workers KV (`SHARES`), only for share links: the raw input, 30-day TTL, max 200 KB |
| Abuse    | Workers Rate Limiting binding: 10 share links per minute per IP |
| Tests    | Vitest (`test/`), covering the parsers, the rules and every built-in sample |

```
shared/            parsers, rules, samples, types (no DOM, no Workers APIs)
  analyze.ts       detect → parse → metrics / hot path → rules
  parsers/         mysql-json, mysql-tree, mysql-table, postgres, es-dsl, es-profile
  rules.ts         warning engine (PostgreSQL rules in rules-postgres.ts)
  samples.ts       the "Try a sample" plans and the warnings each one should raise
worker/index.ts    Hono API
src/               Vue SPA (AnalyzePage, recursive TreeNode, NodeDetails, SampleMenu)
test/              vitest
```

## API

| Method | Path | Body / result |
| ------ | ---- | ------------- |
| `POST` | `/api/analyze` | `{ input, format? }` → normalized tree, warnings, counts. `422 {error:"parse_error", message}` if unreadable. |
| `POST` | `/api/share` | `{ input, format? }` → `201 { id, path, expiresAt }`. Input must parse. `429` when rate-limited, `413` over 200 KB. |
| `GET`  | `/api/share/:id` | `{ input, format, createdAt }` or `404`. |

`format` is `auto` (default), `mysql-json`, `mysql-tree`, `mysql-table`, `pg-text`, `pg-json`, `es-dsl` or `es-profile`. The SPA serves `/s/:id`: it loads the stored input and has the Worker analyze it.

## Run it

```bash
npm install
npm run dev        # Vite + the Worker in workerd, local KV and rate limiter
npm test           # vitest
npm run build      # vue-tsc -b && vite build
```

## Deploy

1. `npx wrangler login`
2. `npx wrangler kv namespace create SHARES` and paste the id into `wrangler.jsonc` (replace `REPLACE_WITH_KV_NAMESPACE_ID`).
3. Make sure `namespace_id` `4302` for the rate limiter is unique in your account.
4. `npm run deploy`
5. Uncomment the `explain.baniamin.com` custom-domain route in `wrangler.jsonc` (or add it in the dashboard) and deploy again.

## Privacy

Plans are parsed in the browser as you type. Nothing is sent to the server until you click **Share link**. Then only the pasted text is stored, for 30 days, under a random 10-character id.

## Licence

The code is open source under the [MIT licence](LICENSE).
