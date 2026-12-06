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

  it('tracks warning changes and leaves unlike engine metrics unpaired', () => {
    const before = analyze('-> Table scan on users  (cost=100 rows=100000)')
    const after = analyze('{"query":{"match_all":{}}}')
    const comparison = comparePlans(before, after)
    expect(comparison.operations.every((item) => !item.before || !item.after)).toBe(true)
    expect(comparison.warnings.resolved).toEqual(before.warnings)
    expect(comparison.warnings.added).toEqual(after.warnings)
  })
})
