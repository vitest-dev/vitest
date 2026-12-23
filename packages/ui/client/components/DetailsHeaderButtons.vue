<script setup lang="ts">
import { computed } from 'vue'
import IconButton from '~/components/IconButton.vue'
import {
  detailsPanelVisible,
  detailsPosition,
  toggleDetailsPosition,
} from '~/composables/navigation'

const emit = defineEmits<{
  (evt: 'toggleDetailsPanel'): void
}>()

const dashboardTitle = computed(() => {
  const v = detailsPanelVisible.value
  const p = detailsPosition.value

  return p === 'right'
    ? v
      ? 'Hide Right Panel'
      : 'Show Right Panel'
    : v
      ? 'Hide Bottom Panel'
      : 'Show Bottom Panel'
})
const dashboardClass = computed(() => {
  const v = detailsPanelVisible.value
  const p = detailsPosition.value

  return v
    ? p === 'right'
      ? 'rotate-180'
      : '-rotate-90'
    : p === 'right'
      ? undefined
      : 'rotate-90'
})
</script>

<template>
  <IconButton
    v-tooltip.bottom="
      `Switch panel position (${detailsPosition === 'bottom' ? 'right' : 'bottom'})`
    "
    :title="`Switch panel position (${detailsPosition === 'bottom' ? 'right' : 'bottom'})`"
    icon="i-carbon:split-screen"
    :class="{ 'rotate-90': detailsPosition === 'right' }"
    @click="toggleDetailsPosition"
  />
  <IconButton
    v-tooltip.bottom="dashboardTitle"
    :title="dashboardTitle"
    icon="i-carbon:side-panel-close"
    :class="dashboardClass"
    @click="emit('toggleDetailsPanel')"
  />
</template>
