<script setup lang="ts">
import { onBeforeUnmount } from 'vue'
import DetailsHeaderButtons from '~/components/DetailsHeaderButtons.vue'
import { browserState } from '~/composables/client'

const embeddedHtml = window.HTML_REPORT_COVERAGE
const src =
  embeddedHtml == null
    ? './coverage/index.html'
    : URL.createObjectURL(new Blob([embeddedHtml], { type: 'text/html' }))

onBeforeUnmount(() => {
  if (embeddedHtml != null) {
    URL.revokeObjectURL(src)
  }
})
</script>

<template>
  <div class="h-full flex flex-col">
    <div class="panel-header">
      <div class="i-carbon:chart-pie text-base text-$accent" />
      <span class="flex-1 truncate">Coverage</span>
      <DetailsHeaderButtons v-if="browserState" />
    </div>
    <iframe id="vitest-ui-coverage" class="flex-1 min-h-0 w-full" title="Coverage" :src="src" />
  </div>
</template>
