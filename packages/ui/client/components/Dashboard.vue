<script setup lang="ts">
import DetailsHeaderButtons from '~/components/DetailsHeaderButtons.vue'
import { browserState } from '~/composables/client'
import TestsFilesContainer from './dashboard/TestsFilesContainer.vue'
</script>

<template>
  <div class="h-full flex flex-col">
    <div v-if="browserState" class="panel-header">
      <div class="i-carbon-dashboard" />
      <span class="flex-1 truncate">Dashboard</span>
      <DetailsHeaderButtons />
    </div>
    <div class="scrolls grid-canvas flex flex-1">
      <TestsFilesContainer />
    </div>
  </div>
</template>
