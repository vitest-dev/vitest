<script setup lang="ts">
defineProps<{
  icon?: string
}>()
</script>

<template>
  <button type="button" class="op70 hover:op100 hover:bg-active rounded p-1">
    <span :class="icon" class="block" />
  </button>
</template>
