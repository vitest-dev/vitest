<script setup lang="ts">
defineProps<{
  label: string
  icon: string
}>()
const modelValue = defineModel<boolean | null>()
</script>

<template>
  <label
    class="filter flex items-center gap-1 text-xs rounded border border-base px-1.5 py-1 cursor-pointer select-none whitespace-nowrap hover:bg-active"
  >
    <input v-model="modelValue" type="checkbox" class="sr-only" />
    <span :class="icon" class="text-sm" aria-hidden="true" />
    <span :class="{ 'text-muted': !modelValue }">{{ label }}</span>
  </label>
</template>

<style scoped>
.filter:has(:checked) {
  background: color-mix(in srgb, currentColor 10%, transparent);
  border-color: color-mix(in srgb, currentColor 50%, transparent);
}

.filter:has(:focus-visible) {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}
</style>
