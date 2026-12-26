<script setup lang="ts">
import { ref, useId } from 'vue'

defineProps<{
  title: string
  icon: `i-${string}`
  count: number
}>()

const expanded = ref(true)
const id = useId()
</script>

<template>
  <section :aria-label="title">
    <h2>
      <button
        type="button"
        class="group w-full flex items-center gap-2 rounded text-13px font-semibold"
        :aria-expanded="expanded"
        :aria-controls="id"
        @click="expanded = !expanded"
      >
        <span :class="icon" class="text-base text-muted" aria-hidden="true" />
        {{ title }}
        <span class="badge text-muted">{{ count }}</span>
        <span class="flex-1 border-t border-base" />
        <span
          class="text-sm text-muted group-hover:text-$accent"
          :class="expanded ? 'i-carbon:chevron-down' : 'i-carbon:chevron-right'"
          aria-hidden="true"
        />
      </button>
    </h2>
    <div v-show="expanded" :id="id" class="mt-2.5 flex flex-col gap-2">
      <slot />
    </div>
  </section>
</template>
