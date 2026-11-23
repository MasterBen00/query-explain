import type { PlanNode } from './types'

/** Creates node ids that are unique within one parse. */
export function idFactory(prefix = 'n') {
  let i = 0
  return () => `${prefix}${++i}`
}

export function makeNode(id: string, init: Partial<PlanNode> & Pick<PlanNode, 'op' | 'kind'>): PlanNode {
  return {
    metric: 0,
    selfMetric: 0,
    flags: [],
    warnings: [],
    details: {},
    children: [],
    ...init,
    id,
  }
}

/** Parses "1.5", 1.5, "1.5K", "2e3" to a number. Returns undefined for anything else. */
export function num(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined
  if (typeof v !== 'string') return undefined
  const m = v.trim().match(/^(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)\s*([KMG])?$/i)
  if (!m) return undefined
  const mult = ({ k: 1e3, m: 1e6, g: 1e9 } as Record<string, number>)[(m[2] ?? '').toLowerCase()] ?? 1
  return Number(m[1]) * mult
}

export function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Copies the scalar (and flat array/object) fields of an object for the details panel. */
export function scalars(obj: Record<string, unknown>, skip: string[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const flat = (x: unknown) => x === null || typeof x !== 'object'
  for (const [k, v] of Object.entries(obj)) {
    if (skip.includes(k)) continue
    if (flat(v)) out[k] = v
    else if (Array.isArray(v) && v.every(flat)) out[k] = v
    else if (isObj(v) && Object.values(v).every(flat)) out[k] = v
  }
  return out
}

/** Depth-first walk. */
export function walk(
  node: PlanNode,
  fn: (n: PlanNode, parent: PlanNode | null, depth: number) => void,
  parent: PlanNode | null = null,
  depth = 0,
) {
  fn(node, parent, depth)
  for (const c of node.children) walk(c, fn, node, depth + 1)
}

/**
 * Makes every node's metric cover its subtree (metric = max(own, sum of children)),
 * computes selfMetric, and marks the hot path: root, then the most expensive child, repeatedly.
 */
export function finalizeMetrics(root: PlanNode) {
  const fill = (n: PlanNode): number => {
    const childSum = n.children.reduce((s, c) => s + fill(c), 0)
    n.metric = Math.max(n.metric || 0, childSum)
    n.selfMetric = Math.max(0, n.metric - childSum)
    return n.metric
  }
  fill(root)
  let cur: PlanNode | undefined = root
  while (cur && cur.metric > 0) {
    cur.hot = true
    cur = cur.children.reduce<PlanNode | undefined>((best, c) => (c.metric > (best?.metric ?? 0) ? c : best), undefined)
  }
}
