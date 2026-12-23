<script setup lang="ts">
import { computed } from 'vue'
import { TRACE_PLAYBACK_SPEEDS, tracePlaybackSpeed } from '~/composables/trace-playback'

defineProps<{
  playing: boolean
  disabled?: boolean
}>()

defineEmits<{
  toggle: []
}>()

// the slider moves over positions, since the speeds aren't evenly spaced
const speedIndex = computed({
  get: () => {
    const index = TRACE_PLAYBACK_SPEEDS.indexOf(tracePlaybackSpeed.value)
    return index === -1 ? TRACE_PLAYBACK_SPEEDS.indexOf(1) : index
  },
  set: (index) => {
    tracePlaybackSpeed.value = TRACE_PLAYBACK_SPEEDS[index] ?? 1
  },
})
const speedLabel = computed(() => `${TRACE_PLAYBACK_SPEEDS[speedIndex.value]}x`)
</script>

<template>
  <div class="flex items-center gap-2 text-xs">
    <button
      type="button"
      data-testid="trace-playback-toggle"
      :disabled="disabled"
      class="flex items-center gap-1 rounded border border-base px-2 py-0.5 enabled:hover:bg-active disabled:op40 disabled:cursor-not-allowed"
      @click="$emit('toggle')"
    >
      <span :class="playing ? 'i-carbon:pause-filled' : 'i-carbon:play-filled-alt'" />
      <span>{{ playing ? 'Pause' : 'Play' }}</span>
    </button>
    <input
      v-model.number="speedIndex"
      type="range"
      min="0"
      :max="TRACE_PLAYBACK_SPEEDS.length - 1"
      step="1"
      aria-label="Playback speed"
      :aria-valuetext="speedLabel"
      class="w-20 cursor-pointer"
    />
    <span data-testid="trace-playback-speed" class="w-8 tabular-nums op70">{{ speedLabel }}</span>
  </div>
</template>
