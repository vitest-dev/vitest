<script setup lang="ts">
defineProps<{
  icon?: `i-${string}` | `dark:i-${string}`
  title?: string
  disabled?: boolean
  active?: boolean
}>()
</script>

<template>
  <button
    :aria-label="title"
    type="button"
    :disabled="disabled"
    class="w-1.5em h-1.5em shrink-0 flex rounded transition-colors"
    :class="{
      'op35 cursor-not-allowed': disabled,
      op70: !disabled && !active,
      'text-$accent bg-$accent-soft': active,
      'hover:bg-active hover:op100': !disabled && !active,
    }"
  >
    <slot>
      <span :class="icon" class="ma block" />
    </slot>
  </button>
</template>
