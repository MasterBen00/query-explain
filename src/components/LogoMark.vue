<script setup lang="ts">
import { useId } from 'vue'
const gid = `qe-g-${useId()}`
</script>

<template>
  <svg viewBox="0 0 64 64" aria-hidden="true">
    <defs>
      <linearGradient :id="gid" x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="#7c6cff" />
        <stop offset=".5" stop-color="#5b8cff" />
        <stop offset="1" stop-color="#22d3ee" />
      </linearGradient>
    </defs>
    <rect width="64" height="64" rx="18" :fill="`url(#${gid})`" />
    <path d="M22 18v28M22 26h12M22 40h12" stroke="#fff" stroke-width="4" stroke-linecap="round" fill="none" />
    <circle cx="22" cy="17" r="5" fill="#fff" />
    <rect x="34" y="21" width="14" height="10" rx="3" fill="#fff" />
    <rect x="34" y="35" width="14" height="10" rx="3" fill="#fff" opacity=".55" />
  </svg>
</template>
