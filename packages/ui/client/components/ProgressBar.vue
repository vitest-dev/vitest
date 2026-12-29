<script setup lang="ts">
import { finished } from '~/composables/client/state'
import { explorerTree } from '~/composables/explorer'

const { summary } = explorerTree
</script>

<template>
  <div class="flex overflow-hidden bg-active" :class="{ running: !finished }" aria-hidden="true">
    <div v-if="summary.filesSuccess" class="bg-$pass" :style="{ flexGrow: summary.filesSuccess }" />
    <div v-if="summary.filesFailed" class="bg-$fail" :style="{ flexGrow: summary.filesFailed }" />
    <div
      v-if="summary.filesSkipped || summary.filesTodo"
      class="bg-$skip"
      :style="{ flexGrow: summary.filesSkipped + summary.filesTodo }"
    />
    <div v-if="summary.filesRunning" class="bg-$warn" :style="{ flexGrow: summary.filesRunning }" />
  </div>
</template>

<style scoped>
@media (prefers-reduced-motion: no-preference) {
  .running > div {
    background-image: repeating-linear-gradient(45deg, #fff3 0 5px, transparent 5px 10px);
    background-size: 14.14px 100%;
    animation: progress 0.6s linear infinite;
  }
}

@keyframes progress {
  to {
    background-position-x: 14.14px;
  }
}
</style>
