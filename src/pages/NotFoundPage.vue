<script setup lang="ts">
import { RouterLink } from 'vue-router'
</script>

<template>
  <section class="rise card mx-auto mt-10 max-w-xl p-10 text-center">
    <p class="eyebrow">404</p>
    <h1 class="font-display mt-2 text-3xl font-bold tracking-tight">No plan at this address</h1>
    <p class="mt-3 text-sm text-muted">There's nothing here.</p>
    <RouterLink to="/" class="btn btn-primary mt-8">Back to the visualizer</RouterLink>
  </section>
</template>
