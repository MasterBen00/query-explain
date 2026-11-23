import type { InjectionKey, Ref } from 'vue'
import type { NodeKind, PlanWarning, Severity } from '../../shared/types'

export interface TreeContext {
  selectedId: Ref<string | null>
  collapsed: Ref<Set<string>>
  max: Ref<number>
  unit: Ref<string>
  warnings: Ref<Map<string, PlanWarning>>
  hottestId: Ref<string | undefined>
  select: (id: string) => void
  toggle: (id: string) => void
}

export const TREE_CTX: InjectionKey<TreeContext> = Symbol('tree')

export const KIND_COLOR: Record<NodeKind, string> = {
  root: '#7c6cff',
  select: '#7c6cff',
  'full-scan': '#fb7185',
  'index-scan': '#f59e0b',
  'index-lookup': '#34d399',
  join: '#5b8cff',
  sort: '#f59e0b',
  temp: '#f59e0b',
  group: '#a78bfa',
  filter: '#22d3ee',
  subquery: '#c084fc',
  limit: '#94a3b8',
  union: '#5b8cff',
  'es-bool': '#5b8cff',
  'es-clause': '#7c6cff',
  'es-leaf': '#22d3ee',
  'es-agg': '#a78bfa',
  'es-shard': '#7c6cff',
  'es-collector': '#94a3b8',
  other: '#94a3b8',
}

export const KIND_LABEL: Partial<Record<NodeKind, string>> = {
  'full-scan': 'full scan',
  'index-scan': 'index scan',
  'index-lookup': 'index',
}

export function worstSeverity(ids: string[], map: Map<string, PlanWarning>): Severity | null {
  let worst: Severity | null = null
  for (const id of ids) {
    const s = map.get(id)?.severity
    if (s === 'critical') return 'critical'
    if (s === 'warn') worst = 'warn'
    else if (s === 'info' && !worst) worst = 'info'
  }
  return worst
}
