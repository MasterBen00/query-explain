import { walk } from './node'
import type { AnalyzeResult, PlanNode, PlanWarning } from './types'

type Delta = { before: number; after: number; delta: number }
type Operation = { before?: PlanNode; after?: PlanNode; cost?: Delta; time?: Delta }

const normalized = (value?: string) => (value ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
const identity = (node: PlanNode) => JSON.stringify([node.kind, normalized(node.op), node.table, node.field])
const engine = (plan: AnalyzeResult) => plan.format.split('-')[0]
const time = (node?: PlanNode) => node?.timeMs === undefined ? undefined : node.timeMs * (node.loops ?? 1)

function delta(before?: number, after?: number): Delta | undefined {
  return before === undefined || after === undefined ? undefined : { before, after, delta: after - before }
}

function flatten(root: PlanNode) {
  const entries: { node: PlanNode; parent?: string }[] = []
  walk(root, (node, parent) => entries.push({ node, parent: parent ? identity(parent) : undefined }))
  return entries
}

// A table can change access methods even when the two operations have different names.
// Never infer a match between repeated references, such as the two sides of a self-join.
function uniqueAccesses(entries: ReturnType<typeof flatten>) {
  const byTable = new Map<string, PlanNode | null>()
  for (const { node } of entries) {
    if (!node.table || !['full-scan', 'index-scan', 'index-lookup'].includes(node.kind)) continue
    byTable.set(node.table, byTable.has(node.table) ? null : node)
  }
  return byTable
}

export function comparePlans(before: AnalyzeResult, after: AnalyzeResult) {
  const sameEngine = engine(before) === engine(after)
  // Parser formats can have different cost conventions and timing scopes.
  const comparable = before.format === after.format
  const remaining = new Map<string, ReturnType<typeof flatten>>()
  const previousNodes = flatten(before.root)
  const nextNodes = flatten(after.root)
  const previousAccesses = uniqueAccesses(previousNodes)
  const nextAccesses = uniqueAccesses(nextNodes)
  for (const entry of nextNodes) {
    const key = identity(entry.node)
    const entries = remaining.get(key) ?? []
    entries.push(entry)
    remaining.set(key, entries)
  }
  const matches = new Map<string, string>()
  const matchedAfter = new Set<string>()
  const operations: Operation[] = []
  for (const { node, parent } of previousNodes) {
    const choices = sameEngine ? remaining.get(identity(node)) : undefined
    const candidates = choices ?? []
    let index = candidates.findIndex((candidate) => candidate.parent === parent && candidate.node.index === node.index)
    if (index < 0) index = candidates.findIndex((candidate) => candidate.node.index === node.index)
    if (index < 0) index = candidates.findIndex((candidate) => candidate.parent === parent)
    const alternate = comparable && node.table && previousAccesses.get(node.table) === node
      ? nextAccesses.get(node.table) : undefined
    const match = candidates.splice(Math.max(0, index), 1)[0]?.node ?? alternate ?? undefined
    if (match) {
      matches.set(node.id, match.id)
      matchedAfter.add(match.id)
    }
    operations.push({
      before: node,
      after: match,
      cost: comparable ? delta(node.cost, match?.cost) : undefined,
      time: comparable ? delta(time(node), time(match)) : undefined,
    })
  }
  for (const entry of nextNodes) {
    if (!matchedAfter.has(entry.node.id)) operations.push({ after: entry.node })
  }

  const added = new Set(after.warnings)
  const resolved: PlanWarning[] = []
  const changed: { before: PlanWarning; after: PlanWarning }[] = []
  let unchanged = 0
  for (const warning of before.warnings) {
    const nodeId = warning.nodeId && matches.get(warning.nodeId)
    const match = sameEngine && (!warning.nodeId || nodeId)
      ? [...added].find((candidate) => candidate.rule === warning.rule && candidate.nodeId === nodeId)
      : undefined
    if (!match) {
      resolved.push(warning)
      continue
    }
    added.delete(match)
    if (match.severity !== warning.severity || match.title !== warning.title || match.explanation !== warning.explanation) {
      changed.push({ before: warning, after: match })
    } else {
      unchanged++
    }
  }
  return {
    operations,
    comparable,
    totals: {
      cost: comparable ? delta(before.root.cost, after.root.cost) : undefined,
      time: comparable ? delta(time(before.root), time(after.root)) : undefined,
    },
    warnings: { added: [...added], resolved, changed, unchanged },
  }
}
