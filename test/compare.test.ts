import { describe, expect, it } from 'vitest'
import { analyze } from '../shared/analyze'
import { comparePlans } from '../shared/compare'

describe('plan comparison', () => {
  it('matches an operation across wrapper changes and separates cost from execution time', () => {
    const before = analyze('-> Table scan on users  (cost=10 rows=10) (actual time=1..4 rows=10 loops=1)')
    const after = analyze('-> Limit: 5 row(s)  (cost=3 rows=5) (actual time=1..2 rows=5 loops=1)\n    -> Table scan on users  (cost=8 rows=10) (actual time=1..3 rows=5 loops=2)')
    const comparison = comparePlans(before, after)
    const match = comparison.operations.find((item) => item.before?.table === 'users')
    expect(match?.after?.table).toBe('users')
    expect(match?.cost?.delta).toBe(-2)
    expect(match?.time?.delta).toBe(2)
    expect(comparison.operations.filter((item) => !item.before)).toHaveLength(1)
  })

  it('pairs a unique table scan with its replacement index range scan', () => {
    const before = analyze('-> Table scan on orders  (cost=920 rows=50000) (actual time=0.12..8.2 rows=50000 loops=1)')
    const after = analyze('-> Index range scan on orders using idx_orders_date  (cost=4.2 rows=150) (actual time=0.03..0.31 rows=150 loops=1)')
    const result = comparePlans(before, after)
    expect(result.operations).toHaveLength(1)
    expect(result.operations[0]?.time?.delta).toBeCloseTo(-7.89)
    expect(result.warnings.resolved.length).toBe(1)
  })

  it('does not guess which instance of a repeated table changed access method', () => {
    const before = analyze('-> Nested loop inner join  (cost=100 rows=20)\n    -> Table scan on orders  (cost=30 rows=10)\n    -> Table scan on orders  (cost=35 rows=20)')
    const after = analyze('-> Index range scan on orders using idx_orders_date  (cost=4.2 rows=150)')
    expect(comparePlans(before, after).operations.some(row => row.before && row.after)).toBe(false)
  })

  it('tracks warning changes and leaves unlike engine metrics unpaired', () => {
    const before = analyze('-> Table scan on users  (cost=100 rows=100000)')
    const after = analyze('{"query":{"match_all":{}}}')
    const comparison = comparePlans(before, after)
    expect(comparison.operations.every((item) => !item.before || !item.after)).toBe(true)
    expect(comparison.warnings.resolved).toEqual(before.warnings)
    expect(comparison.warnings.added).toEqual(after.warnings)
  })
})
