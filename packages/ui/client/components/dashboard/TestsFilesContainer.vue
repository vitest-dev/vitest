<script setup lang="ts">
import logoUrl from '~/assets/favicon.svg?inline'
import { config, isReport } from '~/composables/client'
import { finished } from '~/composables/client/state'
import { explorerTree } from '~/composables/explorer'
import { version } from '../../../package.json'
import TestFilesEntry from './TestFilesEntry.vue'
import TestsEntry from './TestsEntry.vue'
</script>

<template>
  <div class="overview m-auto flex flex-col gap-2 w-full min-w-0 max-w-192">
    <div class="flex flex-col items-center gap-3 mb-6">
      <h1 class="flex items-center gap-3 font-bold tracking-tight leading-none">
        <img class="w-1em" :src="logoUrl" alt="" />
        <span>Vitest <span class="text-$accent">UI</span></span>
      </h1>
      <div class="flex items-center gap-3 text-muted text-xs">
        <span class="font-mono">v{{ version }}</span>
        <span class="h-3 border-l border-base" />
        <span v-if="isReport" class="flex items-center gap-1.5">
          <span class="i-carbon:report" /> HTML report
        </span>
        <span v-else-if="!finished" class="flex items-center gap-1.5">
          <span class="i-carbon:circle-dash animate-spin text-warn" /> Running
        </span>
        <span v-else class="flex items-center gap-1.5">
          <span class="w-1.5 h-1.5 rounded-full bg-$accent" />
          {{ config.watch ? 'Watch mode' : 'Connected' }}
        </span>
      </div>
    </div>
    <div
      v-if="explorerTree.summary.files === 0 && finished"
      class="text-muted text-sm text-center mb-2"
    >
      No tests found
    </div>
    <section aria-label="Tests">
      <TestsEntry />
    </section>
    <TestFilesEntry />
  </div>
</template>

<style scoped>
.overview {
  padding: 24px min(5%, 32px);
  container-type: inline-size;
}

h1 {
  font-size: clamp(28px, 8cqi, 40px);
}
</style>
