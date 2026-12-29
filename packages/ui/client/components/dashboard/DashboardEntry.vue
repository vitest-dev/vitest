<script setup lang="ts">
defineProps<{
  icon?: string
  interactive?: boolean
}>()
</script>

<template>
  <component
    :is="interactive ? 'button' : 'div'"
    :type="interactive ? 'button' : undefined"
    class="entry flex flex-col items-center justify-center gap-2 border border-base bg-base rounded-md transition-colors"
  >
    <span class="flex gap-2 items-center text-2xl font-mono leading-none">
      <span v-if="icon" :class="icon" aria-hidden="true" />
      <slot name="body" />
    </span>
    <span class="text-muted text-13px">
      <slot name="header" />
    </span>
  </component>
</template>

<style scoped>
.entry {
  flex: 1 0 6.5rem;
  padding: clamp(12px, 3cqi, 20px) 10px;
}

@container (max-width: 410px) {
  .entry {
    flex-basis: 40%;
  }
}

button.entry:hover,
button.entry[aria-pressed='true'] {
  border-color: color-mix(in srgb, currentColor 45%, transparent);
  background-color: color-mix(in srgb, currentColor 6%, var(--background-color));
}
</style>
