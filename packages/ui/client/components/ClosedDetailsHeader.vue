<script setup lang="ts">
import DetailsHeaderButtons from '~/components/DetailsHeaderButtons.vue'

const emit = defineEmits<{
  (evt: 'toggleDetailsPanel'): void
}>()
</script>

<template>
  <div class="panel-header">
    <div class="flex-1" />
    <DetailsHeaderButtons
      @toggle-details-panel="emit('toggleDetailsPanel')"
    />
  </div>
</template>
