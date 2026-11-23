<script setup lang="ts">
import { computed, inject } from 'vue'
import type { PlanNode } from '../../shared/types'
import { compact, metricText } from '../lib/format'
import { KIND_COLOR, KIND_LABEL, TREE_CTX, worstSeverity } from '../lib/tree'

defineOptions({ name: 'TreeNode' })
const props = defineProps<{ node: PlanNode }>()
const ctx = inject(TREE_CTX)!

const open = computed(() => !ctx.collapsed.value.has(props.node.id))
const selected = computed(() => ctx.selectedId.value === props.node.id)
const pct = computed(() => (ctx.max.value > 0 ? Math.max(0.5, (props.node.metric / ctx.max.value) * 100) : 0))
const sev = computed(() => worstSeverity(props.node.warnings, ctx.warnings.value))
const isHottest = computed(() => ctx.hottestId.value === props.node.id)
const rowsText = computed(() => {
  const n = props.node
  if (n.actualRows !== undefined) {
    const loops = n.loops && n.loops > 1 ? ` × ${compact(n.loops)} loops` : ''
    return `${compact(n.actualRows)} rows${loops}${n.rows !== undefined ? ` (est. ${compact(n.rows)})` : ''}`
  }
  return n.rows !== undefined ? `${compact(n.rows)} rows` : ''
})
</script>

<template>
  <li>
    <div
      class="tree-row flex min-w-[17rem] cursor-pointer items-start gap-2 px-2 py-2"
      :class="{ 'is-selected': selected, 'is-hot': node.hot }"
      role="treeitem"
      :aria-expanded="node.children.length ? open : undefined"
      :aria-selected="selected"
      tabindex="0"
      @click="ctx.select(node.id)"
      @keydown.enter.prevent="ctx.select(node.id)"
      @keydown.space.prevent="node.children.length && ctx.toggle(node.id)"
    >
      <button
        v-if="node.children.length"
        type="button"
        class="mt-0.5 grid size-5 shrink-0 place-items-center rounded-md text-faint hover:bg-raised hover:text-fg"
        :aria-label="open ? 'Collapse' : 'Expand'"
        @click.stop="ctx.toggle(node.id)"
      >
        <svg viewBox="0 0 24 24" class="size-3.5 transition-transform" :class="open ? 'rotate-90' : ''" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
          <path d="m9 6 6 6-6 6" />
        </svg>
      </button>
      <span v-else class="size-5 shrink-0" />

      <span class="mt-[0.45rem] size-2 shrink-0 rounded-full" :style="{ background: KIND_COLOR[node.kind] }" />

      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span class="text-sm font-semibold">{{ node.op }}</span>
          <span v-if="node.table" class="rounded-md bg-surface-2 px-1.5 py-0.5 font-mono text-[0.6875rem] text-fg">{{ node.table }}</span>
          <span v-if="node.index" class="rounded-md bg-ok/10 px-1.5 py-0.5 font-mono text-[0.6875rem] text-ok">{{ node.index }}</span>
          <span v-if="KIND_LABEL[node.kind]" class="font-mono text-[0.625rem] uppercase tracking-[0.12em]" :style="{ color: KIND_COLOR[node.kind] }">{{ KIND_LABEL[node.kind] }}</span>
          <span v-if="isHottest" class="sev-badge sev-critical">hottest</span>
          <span v-if="sev" class="sev-badge" :class="`sev-${sev}`">{{ node.warnings.length }} {{ sev === 'warn' ? 'warning' : sev }}</span>
        </div>
        <p v-if="node.label" class="mt-0.5 line-clamp-2 font-mono text-[0.6875rem] break-all text-muted">{{ node.label }}</p>
        <div class="mt-1.5 flex items-center gap-3">
          <div class="metric-bar min-w-12 flex-1" :class="{ 'is-hot': isHottest }">
            <span :style="{ width: `${pct}%` }" />
          </div>
          <span class="shrink-0 font-mono text-[0.6875rem] text-muted tabular-nums">
            <template v-if="rowsText">{{ rowsText }} · </template>{{ metricText(node.metric, ctx.unit.value) }}
          </span>
        </div>
      </div>
    </div>

    <ul v-if="node.children.length && open" class="tree-guide ml-[1.1rem] pl-2" role="group">
      <TreeNode v-for="c in node.children" :key="c.id" :node="c" />
    </ul>
  </li>
</template>
