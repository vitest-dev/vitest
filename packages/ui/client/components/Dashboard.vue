<script setup lang="ts">
import DetailsHeaderButtons from '~/components/DetailsHeaderButtons.vue'
import { browserState } from '~/composables/client'
import TestsFilesContainer from './dashboard/TestsFilesContainer.vue'

const emit = defineEmits<{
  (evt: 'toggleDetailsPanel'): void
}>()
</script>

<template>
  <div class="h-full flex flex-col">
    <div v-if="browserState" class="panel-header">
      <div class="i-carbon-dashboard" />
      <span class="flex-1 truncate">Dashboard</span>
      <DetailsHeaderButtons
        @toggle-details-panel="emit('toggleDetailsPanel')"
      />
    </div>
    <div class="scrolls grid-canvas flex flex-1">
      <TestsFilesContainer />
    </div>
  </div>
</template>
