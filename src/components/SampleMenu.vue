<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { SAMPLES, type Sample } from '../../shared/samples'

const emit = defineEmits<{ pick: [sample: Sample] }>()
const open = ref(false)
const root = ref<HTMLElement | null>(null)

function onDoc(e: MouseEvent) {
  if (open.value && root.value && !root.value.contains(e.target as Node)) open.value = false
}
function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') open.value = false
}
onMounted(() => {
  document.addEventListener('click', onDoc)
  document.addEventListener('keydown', onKey)
})
onBeforeUnmount(() => {
  document.removeEventListener('click', onDoc)
  document.removeEventListener('keydown', onKey)
})

function pick(s: Sample) {
  open.value = false
  emit('pick', s)
}
</script>

<template>
  <div ref="root" class="relative">
    <button type="button" class="btn btn-ghost btn-sm" :aria-expanded="open" aria-haspopup="menu" @click="open = !open">
      <svg viewBox="0 0 24 24" class="size-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M9 3h6M10 3v6l-5 9a2 2 0 0 0 1.7 3h10.6a2 2 0 0 0 1.7-3l-5-9V3" />
      </svg>
      Try a sample
    </button>
    <div
      v-if="open"
      role="menu"
      class="card scroll-thin absolute left-0 z-30 mt-2 max-h-[70vh] overflow-y-auto w-[min(23rem,calc(100vw-2rem))] !rounded-[20px] p-1.5"
    >
      <button
        v-for="s in SAMPLES"
        :key="s.id"
        type="button"
        role="menuitem"
        class="block w-full cursor-pointer rounded-[14px] px-3 py-2.5 text-left hover:bg-surface-2"
        @click="pick(s)"
      >
        <span class="block text-sm font-semibold">{{ s.title }}</span>
        <span class="mt-0.5 block text-xs text-muted">{{ s.blurb }}</span>
      </button>
    </div>
  </div>
</template>
