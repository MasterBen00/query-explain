<script setup lang="ts">
import { computed, nextTick, onMounted, provide, ref, shallowRef, watch } from 'vue'
import { analyze, detectFormat } from '../../shared/analyze'
import { walk } from '../../shared/node'
import type { Sample } from '../../shared/samples'
import { FORMAT_LABELS, ParseError, type AnalyzeResult, type FormatChoice, type PlanNode, type PlanWarning, type Severity } from '../../shared/types'
import NodeDetails from '../components/NodeDetails.vue'
import SampleMenu from '../components/SampleMenu.vue'
import TreeNode from '../components/TreeNode.vue'
import { analyzeRemote, ApiError, createShare, loadShare } from '../lib/api'
import { useClipboard } from '../lib/clipboard'
import { metricText } from '../lib/format'
import { TREE_CTX } from '../lib/tree'

const props = defineProps<{ id?: string }>()

const FORMAT_OPTIONS: { value: FormatChoice; label: string }[] = [
  { value: 'auto', label: 'Auto-detect' },
  ...(Object.entries(FORMAT_LABELS) as [FormatChoice, string][]).map(([value, label]) => ({ value, label })),
]

const input = ref('')
const format = ref<FormatChoice>('auto')
const result = shallowRef<AnalyzeResult | null>(null)
const error = ref('')
const loadingShare = ref(false)
const fromServer = ref(false)
/** Set while we load a shared plan, so the local watcher doesn't overwrite the server result. */
let suppressLocal = false

const selectedId = ref<string | null>(null)
const collapsed = ref(new Set<string>())

const detected = computed(() => (format.value === 'auto' && input.value.trim() ? detectFormat(input.value) : null))

/* ---- analysis --------------------------------------------------------- */

let timer: ReturnType<typeof setTimeout> | undefined
function runLocal() {
  if (!input.value.trim()) {
    result.value = null
    error.value = ''
    return
  }
  try {
    setResult(analyze(input.value, format.value))
    error.value = ''
  } catch (e) {
    result.value = null
    error.value = e instanceof ParseError ? e.message : 'Something went wrong while parsing this plan.'
    if (!(e instanceof ParseError)) console.error(e)
  }
}

function setResult(r: AnalyzeResult) {
  const prevFormat = result.value?.format
  result.value = r
  collapsed.value = new Set()
  if (!selectedId.value || prevFormat !== r.format || !findNode(r.root, selectedId.value)) {
    selectedId.value = r.warnings[0]?.nodeId ?? r.hottestNodeId ?? r.root.id
  }
}

watch([input, format], () => {
  if (suppressLocal) return
  fromServer.value = false
  share.value = null
  clearTimeout(timer)
  timer = setTimeout(runLocal, 180)
})

onMounted(async () => {
  if (!props.id) return
  loadingShare.value = true
  suppressLocal = true
  try {
    const stored = await loadShare(props.id)
    if (!stored) {
      error.value = 'This share link has expired or never existed.'
      return
    }
    input.value = stored.input
    format.value = stored.format
    // Shared plans are analyzed by the Worker (same parser and rules).
    setResult(await analyzeRemote(stored.input, stored.format))
    fromServer.value = true
  } catch (e) {
    error.value = e instanceof ApiError ? e.message : 'Could not load this shared plan.'
  } finally {
    await nextTick()
    suppressLocal = false
    loadingShare.value = false
  }
})

function pickSample(s: Sample) {
  format.value = 'auto'
  input.value = s.input
  clearTimeout(timer)
  runLocal()
  nextTick(() => document.getElementById('results')?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
}

function clearAll() {
  input.value = ''
  format.value = 'auto'
}

/* ---- tree context ----------------------------------------------------- */

function findNode(root: PlanNode, id: string): PlanNode | null {
  let hit: PlanNode | null = null
  walk(root, (n) => {
    if (!hit && n.id === id) hit = n
  })
  return hit
}

const warningsById = computed(() => new Map((result.value?.warnings ?? []).map((w) => [w.id, w])))
const selectedNode = computed(() => (result.value && selectedId.value ? findNode(result.value.root, selectedId.value) : null))
const selectedWarnings = computed(() => (selectedNode.value?.warnings ?? []).map((id) => warningsById.value.get(id)).filter((w): w is PlanWarning => !!w))

provide(TREE_CTX, {
  selectedId,
  collapsed,
  max: computed(() => result.value?.maxMetric ?? 0),
  unit: computed(() => result.value?.metricUnit ?? ''),
  warnings: warningsById,
  hottestId: computed(() => result.value?.hottestNodeId),
  select: (id: string) => (selectedId.value = id),
  toggle: (id: string) => {
    const next = new Set(collapsed.value)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    collapsed.value = next
  },
})

function expandAll() {
  collapsed.value = new Set()
}
function collapseAll() {
  if (!result.value) return
  const next = new Set<string>()
  walk(result.value.root, (n, _p, depth) => {
    if (depth >= 1 && n.children.length) next.add(n.id)
  })
  collapsed.value = next
}

/** Selects a node from the warnings list: expands its ancestors and scrolls to it. */
function focusWarning(w: PlanWarning) {
  if (!result.value || !w.nodeId) return
  const path: string[] = []
  const find = (n: PlanNode): boolean => {
    if (n.id === w.nodeId) return true
    for (const c of n.children) {
      if (find(c)) {
        path.push(n.id)
        return true
      }
    }
    return false
  }
  find(result.value.root)
  const next = new Set(collapsed.value)
  path.forEach((id) => next.delete(id))
  collapsed.value = next
  selectedId.value = w.nodeId
  nextTick(() => {
    const el = document.querySelector('[role="treeitem"][aria-selected="true"]')
    el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  })
}

/* ---- share ------------------------------------------------------------ */

const share = ref<{ url: string } | null>(null)
const sharing = ref(false)
const shareError = ref('')
const { copied, copy } = useClipboard()

async function doShare() {
  if (!result.value) return
  sharing.value = true
  shareError.value = ''
  try {
    const res = await createShare(input.value, format.value)
    share.value = { url: `${location.origin}${res.path}` }
    copy(share.value.url)
  } catch (e) {
    shareError.value =
      e instanceof ApiError && e.code === 'rate_limited'
        ? 'Too many share links from your network. Try again in a minute.'
        : e instanceof ApiError && e.code === 'too_large'
          ? 'This plan is over the 200 KB share limit.'
          : 'Could not create a share link.'
  } finally {
    sharing.value = false
  }
}

const SEV_ORDER: Severity[] = ['critical', 'warn', 'info']
const SEV_TEXT: Record<Severity, string> = { critical: 'Critical', warn: 'Warnings', info: 'Info' }
</script>

<template>
  <div>
    <section class="rise mx-auto max-w-2xl pt-4 pb-8 text-center sm:pt-8 sm:pb-10">
      <p class="eyebrow mb-4 inline-flex items-center gap-2">
        <span class="pulse-dot inline-block size-1.5 rounded-full bg-cyan text-cyan/50"></span>
        Query plan visualizer
      </p>
      <h1 class="font-display text-[2.3rem] leading-[1.04] font-bold tracking-[-0.03em] text-balance sm:text-[3.4rem]">
        See why your query is <span class="text-gradient">slow.</span>
      </h1>
      <p class="mx-auto mt-4 max-w-xl text-[1.0625rem] leading-relaxed text-pretty text-muted">
        Paste a MySQL <code class="font-mono text-[0.9em] text-fg">EXPLAIN</code> (tabular, JSON or ANALYZE), a PostgreSQL <code class="font-mono text-[0.9em] text-fg">EXPLAIN</code> (text or JSON) or an Elasticsearch query / profile. Get a readable tree, the hot path, and
        plain-English fixes.
      </p>
    </section>

    <!-- Input -->
    <section class="rise card card-glow p-4 sm:p-6" style="animation-delay: 60ms">
      <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
        <label for="plan" class="eyebrow px-1">Your plan</label>
        <div class="flex flex-wrap items-center gap-2">
          <SampleMenu @pick="pickSample" />
          <label class="sr-only" for="format">Input format</label>
          <select id="format" v-model="format" class="field !w-auto !rounded-full !py-2 !pr-8 !pl-3.5 text-[0.8125rem]">
            <option v-for="o in FORMAT_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
          </select>
        </div>
      </div>
      <textarea
        id="plan"
        v-model="input"
        spellcheck="false"
        autocomplete="off"
        placeholder="EXPLAIN FORMAT=JSON SELECT ...   ·   EXPLAIN ANALYZE SELECT ...   ·   GET /logs/_search { &quot;profile&quot;: true, ... }"
        class="field scroll-thin min-h-44 resize-y font-mono text-[0.8125rem] leading-relaxed whitespace-pre"
        :disabled="loadingShare"
      ></textarea>
      <div class="mt-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p class="text-xs text-faint">
          <template v-if="loadingShare">Loading shared plan…</template>
          <template v-else-if="format === 'auto' && detected">Detected: <span class="text-muted">{{ FORMAT_LABELS[detected] }}</span></template>
          <template v-else-if="result">Parsed as {{ result.formatLabel }}</template>
          <template v-else>Parsed in your browser as you type. Nothing is sent until you share.</template>
        </p>
        <div class="flex gap-2">
          <button v-if="input" type="button" class="btn btn-ghost btn-sm" @click="clearAll">Clear</button>
          <button type="button" class="btn btn-primary btn-sm" :disabled="!result || sharing" @click="doShare">
            {{ sharing ? 'Creating link…' : 'Share link' }}
          </button>
        </div>
      </div>

      <div v-if="share" class="mt-4 flex items-center gap-2 rounded-[20px] border border-signal/40 bg-surface-2 p-1.5 pl-4">
        <input :value="share.url" readonly class="min-w-0 flex-1 bg-transparent font-mono text-[0.8125rem] outline-none" @focus="($event.target as HTMLInputElement).select()" />
        <button type="button" class="btn btn-primary btn-sm shrink-0" @click="copy(share.url)">{{ copied ? 'Copied ✓' : 'Copy' }}</button>
      </div>
      <p v-if="shareError" class="mt-3 text-sm text-danger">{{ shareError }}</p>
      <p v-if="error" class="mt-4 rounded-[16px] border border-danger/30 bg-danger/5 px-4 py-3 text-sm text-danger" role="alert">{{ error }}</p>
    </section>

    <!-- Results -->
    <section v-if="result" id="results" class="mt-6 scroll-mt-4 space-y-6">
      <div class="flex flex-wrap items-center gap-2">
        <span class="chip">{{ result.formatLabel }}</span>
        <span class="chip">{{ result.nodeCount }} nodes</span>
        <span class="chip">total {{ result.metricLabel }}: {{ metricText(result.maxMetric, result.metricUnit) }}</span>
        <span v-if="fromServer" class="chip">analyzed by the worker</span>
        <span v-for="s in SEV_ORDER" :key="s" class="sev-badge" :class="`sev-${s}`">{{ result.counts[s] }} {{ SEV_TEXT[s] }}</span>
      </div>

      <!-- Warnings -->
      <div class="card p-4 sm:p-6">
        <h2 class="font-display text-xl font-semibold tracking-tight">Findings</h2>
        <p v-if="!result.warnings.length" class="mt-2 text-sm text-muted">
          No problems found. Every access uses an index or the data is small. <span class="text-ok">Nice plan.</span>
        </p>
        <ul v-else class="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
          <li v-for="w in result.warnings" :key="w.id" class="min-w-0">
            <button
              type="button"
              class="h-full w-full cursor-pointer rounded-[18px] [overflow-wrap:anywhere] border border-line bg-surface-2 p-3.5 text-left transition-colors hover:border-line-strong"
              :class="[`sev-${w.severity}`, selectedNode?.warnings.includes(w.id) ? '!border-signal/50' : '']"
              @click="focusWarning(w)"
            >
              <span class="sev-badge">{{ w.severity }}</span>
              <span class="mt-1.5 block text-sm font-semibold break-words">{{ w.title }}</span>
              <span class="mt-1 block text-xs leading-relaxed text-muted">{{ w.explanation }}</span>
              <span class="mt-1.5 block text-xs leading-relaxed"><span class="font-semibold">Fix: </span><span class="text-muted">{{ w.fix }}</span></span>
            </button>
          </li>
        </ul>
      </div>

      <div class="grid gap-6 lg:grid-cols-[minmax(0,1fr)_23rem]">
        <!-- Tree -->
        <div class="card min-w-0 p-3 sm:p-5">
          <div class="mb-3 flex flex-wrap items-center justify-between gap-2 px-1">
            <div>
              <h2 class="font-display text-xl font-semibold tracking-tight">Plan tree</h2>
              <p class="mt-0.5 text-xs text-faint">
                Bars: {{ result.metricLabel }} relative to the whole plan.
                <span class="inline-flex items-center gap-1"><span class="inline-block h-2.5 w-1 rounded bg-signal"></span> hot path</span>
              </p>
            </div>
            <div class="flex gap-1.5">
              <button type="button" class="btn btn-ghost btn-sm" @click="expandAll">Expand</button>
              <button type="button" class="btn btn-ghost btn-sm" @click="collapseAll">Collapse</button>
            </div>
          </div>
          <div class="scroll-thin max-h-[75vh] overflow-auto pr-1">
            <ul role="tree" aria-label="Query plan" class="min-w-full">
              <TreeNode :node="result.root" />
            </ul>
          </div>
        </div>

        <!-- Details -->
        <aside class="card min-w-0 self-start p-4 sm:p-5 lg:sticky lg:top-4">
          <p class="eyebrow mb-3">Node details</p>
          <NodeDetails
            v-if="selectedNode"
            :node="selectedNode"
            :warnings="selectedWarnings"
            :metric-label="result.metricLabel"
            :unit="result.metricUnit"
            :max="result.maxMetric"
          />
          <p v-else class="text-sm text-muted">Click a node to see everything the plan says about it.</p>
        </aside>
      </div>
    </section>
  </div>
</template>
