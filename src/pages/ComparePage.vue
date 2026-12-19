<script setup lang="ts">
import { nextTick, reactive, shallowRef, watch } from 'vue'
import { useRoute } from 'vue-router'
import { analyze } from '../../shared/analyze'
import { comparePlans } from '../../shared/compare'
import { FORMAT_LABELS, type AnalyzeResult, type FormatChoice, type PlanNode } from '../../shared/types'

const inputs = reactive({
  before: { plan: '', format: 'auto' as FormatChoice, error: '' },
  after: { plan: '', format: 'auto' as FormatChoice, error: '' },
})
const sides = ['before', 'after'] as const
const comparison = shallowRef<(ReturnType<typeof comparePlans> & { labels: string[] }) | null>(null)
const number = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 5 })
const operation = (node?: PlanNode) => node ? [node.op, node.table && !node.op.includes(node.table) ? node.table : '', node.index && !node.op.includes(node.index) ? node.index : ''].filter(Boolean).join(' · ') : '—'
const label = (side: (typeof sides)[number]) => side === 'before' ? 'Before' : 'After'

watch(sides.map((side) => () => [inputs[side].plan, inputs[side].format]), () => {
  comparison.value = null
  for (const side of sides) inputs[side].error = ''
})

function compare() {
  const plans = sides.map((side): AnalyzeResult | null => {
    const input = inputs[side]
    input.error = ''
    try {
      return analyze(input.plan, input.format)
    } catch (error) {
      input.error = error instanceof Error ? error.message : 'Unable to read the plan.'
      return null
    }
  })
  const [before, after] = plans
  if (before && after) comparison.value = { ...comparePlans(before, after), labels: [before.formatLabel, after.formatLabel] }
}

function loadExample() {
  inputs.before.plan = '-> Table scan on orders  (cost=920 rows=50000) (actual time=0.12..8.2 rows=50000 loops=1)'
  inputs.after.plan = '-> Index range scan on orders using idx_orders_date  (cost=4.2 rows=150) (actual time=0.03..0.31 rows=150 loops=1)'
  inputs.before.format = inputs.after.format = 'auto'
}

async function swapPlans() {
  const compared = comparison.value !== null
  const before = { ...inputs.before }
  inputs.before.plan = inputs.after.plan
  inputs.before.format = inputs.after.format
  inputs.after.plan = before.plan
  inputs.after.format = before.format
  if (compared) {
    await nextTick()
    compare()
  }
}

if (useRoute().query.example === 'orders') loadExample()

function showDelta(value?: { before: number; after: number; delta: number }, unit = '') {
  if (!value) return '—'
  const change = value.delta > 0 ? '+' : ''
  return `${number.format(value.before)} → ${number.format(value.after)}${unit} (${change}${number.format(value.delta)}${unit})`
}

function downloadComparison() {
  const result = comparison.value
  if (!result) return
  const { warnings, totals } = result
  const lines = [
    'Query plan comparison (before → after)',
    result.labels.join(' → '),
    result.comparable ? 'Measured time includes loops where reported.' : 'Cost and time deltas require the same input format on both sides.',
    '',
    `Root estimated cost: ${showDelta(totals.cost)}`,
    `Root measured time: ${showDelta(totals.time, ' ms')}`,
    '',
    'Operations',
    ...result.operations.map(row => `${operation(row.before)} → ${operation(row.after)} | Cost: ${showDelta(row.cost)} | Time: ${showDelta(row.time, ' ms')}`),
    '',
    'Warnings',
    `${warnings.added.length} added · ${warnings.resolved.length} resolved · ${warnings.changed.length} changed · ${warnings.unchanged} unchanged`,
    ...warnings.added.map(warning => `Added: ${warning.title}`),
    ...warnings.resolved.map(warning => `Resolved: ${warning.title}`),
    ...warnings.changed.map(({ before, after }) => `Changed: ${before.title} (${before.severity}) → ${after.title} (${after.severity})`),
  ]
  const url = URL.createObjectURL(new Blob([lines.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = 'query-plan-comparison.txt'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
</script>

<template>
  <div class="space-y-6 pt-4 sm:pt-8">
    <header class="max-w-2xl">
      <h1 class="font-display text-4xl font-bold tracking-tight">Compare query plans</h1>
      <p class="mt-3 text-muted">Paste a baseline and a revised plan to see which operations, estimates, and warnings changed. Comparison runs in your browser.</p>
    </header>
    <form class="space-y-4" @submit.prevent="compare">
      <div class="grid gap-4 md:grid-cols-2">
        <section v-for="side in sides" :key="side" class="card min-w-0 p-4 sm:p-5">
          <label :for="`plan-${side}`" class="font-display text-lg font-semibold">{{ label(side) }} plan</label>
          <label class="mt-3 block text-sm text-muted">
            Input format
            <select v-model="inputs[side].format" class="field mt-1">
              <option value="auto">Detect automatically</option>
              <option v-for="(name, format) in FORMAT_LABELS" :key="format" :value="format">{{ name }}</option>
            </select>
          </label>
          <textarea :id="`plan-${side}`" v-model="inputs[side].plan" class="field mt-3 min-h-40 resize-y font-mono text-sm" spellcheck="false"
                    :aria-invalid="Boolean(inputs[side].error)" :aria-describedby="inputs[side].error ? `error-${side}` : undefined" />
          <p v-if="inputs[side].error" :id="`error-${side}`" class="mt-2 text-sm text-danger" role="alert">{{ inputs[side].error }}</p>
        </section>
      </div>
      <div class="flex flex-wrap gap-2">
        <button class="btn btn-primary" type="submit">Compare plans</button>
        <button class="btn btn-ghost" type="button" :disabled="!inputs.before.plan && !inputs.after.plan" @click="swapPlans">Swap plans</button>
        <button class="btn btn-ghost" type="button" @click="loadExample">Load an example</button>
      </div>
    </form>

    <section v-if="comparison" class="space-y-4" aria-labelledby="comparison-title">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 id="comparison-title" class="font-display text-2xl font-semibold">Comparison results</h2>
        <button type="button" class="btn btn-sm" @click="downloadComparison">Download comparison</button>
      </div>
      <p class="text-sm text-muted">
        {{ comparison.labels.join(' → ') }}.
        {{ comparison.comparable ? 'Measured time includes loops where reported.' : 'Cost and time deltas require the same input format on both sides.' }}
      </p>
      <template v-for="row in comparison.operations" :key="row.before?.id ?? 'new-' + row.after?.id">
        <p v-if="row.before?.table && row.after && row.before.kind !== row.after.kind" class="card p-4">
          Access method changed on <strong>{{ row.before.table }}</strong> · {{ operation(row.before) }} → {{ operation(row.after) }}
        </p>
      </template>
      <dl class="grid gap-3 sm:grid-cols-2">
        <div class="card p-4"><dt class="text-sm text-muted">Root estimated cost</dt><dd class="mt-1 break-words font-mono">{{ showDelta(comparison.totals.cost) }}</dd></div>
        <div class="card p-4"><dt class="text-sm text-muted">Root measured time</dt><dd class="mt-1 break-words font-mono">{{ showDelta(comparison.totals.time, ' ms') }}</dd></div>
      </dl>
      <div class="card min-w-0 overflow-x-auto">
        <table class="w-full border-collapse text-left text-sm">
          <caption class="sr-only">Equivalent operations before and after</caption>
          <thead>
            <tr class="border-b border-line text-muted">
              <th scope="col" class="p-3">Before operation</th><th scope="col" class="p-3">After operation</th>
              <th scope="col" class="p-3">Estimated cost</th><th scope="col" class="p-3">Measured time</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in comparison.operations" :key="`${row.before?.id ?? ''}|${row.after?.id ?? ''}`" class="border-b border-line last:border-0">
              <td class="min-w-36 p-3 break-words">{{ operation(row.before) }}</td>
              <td class="min-w-36 p-3 break-words">{{ operation(row.after) }}</td>
              <td class="p-3 font-mono whitespace-nowrap">{{ showDelta(row.cost) }}</td>
              <td class="p-3 font-mono whitespace-nowrap">{{ showDelta(row.time, ' ms') }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <section class="card p-4 sm:p-5" aria-labelledby="warning-changes-title">
        <h3 id="warning-changes-title" class="font-display text-lg font-semibold">Warning changes</h3>
        <p class="mt-2 text-sm text-muted">{{ comparison.warnings.added.length }} added · {{ comparison.warnings.resolved.length }} resolved · {{ comparison.warnings.changed.length }} changed · {{ comparison.warnings.unchanged }} unchanged</p>
        <ul class="mt-3 space-y-2 text-sm">
          <li v-for="warning in comparison.warnings.added" :key="`added-${warning.id}`"><strong>Added</strong> · {{ warning.title }}</li>
          <li v-for="warning in comparison.warnings.resolved" :key="`removed-${warning.id}`"><strong>Resolved</strong> · {{ warning.title }}</li>
          <li v-for="{ before, after } in comparison.warnings.changed" :key="`changed-${before.id}`"><strong>Changed</strong> · {{ before.title }} ({{ before.severity }}) → {{ after.title }} ({{ after.severity }})</li>
        </ul>
      </section>
    </section>
  </div>
</template>
