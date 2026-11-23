<script setup lang="ts">
import { computed } from 'vue'
import type { PlanNode, PlanWarning } from '../../shared/types'
import { compact, metricText } from '../lib/format'
import { KIND_COLOR } from '../lib/tree'

const props = defineProps<{ node: PlanNode; warnings: PlanWarning[]; metricLabel: string; unit: string; max: number }>()

const facts = computed(() => {
  const n = props.node
  const rows: [string, string][] = []
  const push = (k: string, v: unknown) => {
    if (v !== undefined && v !== null && v !== '') rows.push([k, String(v)])
  }
  push('Table', n.table)
  push('Index', n.index)
  push('Access type', n.accessType)
  if (n.possibleKeys?.length) push('Possible keys', n.possibleKeys.join(', '))
  push('Field', n.field)
  push('Value', n.value)
  if (n.rows !== undefined) push('Rows (estimate)', compact(n.rows))
  if (n.actualRows !== undefined) push('Rows (actual / loop)', compact(n.actualRows))
  if (n.loops !== undefined) push('Loops', compact(n.loops))
  if (n.cost !== undefined) push('Cost', compact(n.cost))
  if (n.timeMs !== undefined) push('Time', `${compact(n.timeMs)} ms`)
  push(`${props.metricLabel} (subtree)`, `${metricText(n.metric, props.unit)}${props.max ? ` · ${Math.round((n.metric / props.max) * 100)}%` : ''}`)
  push(`${props.metricLabel} (self)`, metricText(n.selfMetric, props.unit))
  return rows
})

const raw = computed(() => JSON.stringify(props.node.details, null, 2))
</script>

<template>
  <div>
    <div class="flex items-start gap-2.5">
      <span class="mt-2 size-2.5 shrink-0 rounded-full" :style="{ background: KIND_COLOR[node.kind] }" />
      <div class="min-w-0">
        <h3 class="font-display text-lg leading-snug font-semibold tracking-tight break-words">{{ node.op }}</h3>
        <p v-if="node.label" class="mt-1 font-mono text-xs break-all text-muted">{{ node.label }}</p>
      </div>
    </div>

    <dl class="mt-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
      <template v-for="[k, v] in facts" :key="k">
        <dt class="text-faint">{{ k }}</dt>
        <dd class="font-mono text-[0.8125rem] break-all">{{ v }}</dd>
      </template>
    </dl>

    <div v-if="node.flags.length" class="mt-4 flex flex-wrap gap-1.5">
      <span v-for="f in node.flags" :key="f" class="chip !py-0.5 !text-[0.625rem]">{{ f }}</span>
    </div>

    <div v-if="warnings.length" class="mt-5 space-y-3">
      <div v-for="w in warnings" :key="w.id" class="rounded-[16px] border border-line bg-surface-2 p-3 [overflow-wrap:anywhere]" :class="`sev-${w.severity}`">
        <span class="sev-badge">{{ w.severity }}</span>
        <p class="mt-1.5 text-sm font-semibold">{{ w.title }}</p>
        <p class="mt-1 text-xs leading-relaxed text-muted">{{ w.explanation }}</p>
        <p class="mt-1.5 text-xs leading-relaxed"><span class="font-semibold text-fg">Fix: </span><span class="text-muted">{{ w.fix }}</span></p>
      </div>
    </div>

    <p class="eyebrow mt-5 mb-2">Raw details</p>
    <pre class="code-block scroll-thin max-h-80 overflow-auto">{{ raw }}</pre>
  </div>
</template>
