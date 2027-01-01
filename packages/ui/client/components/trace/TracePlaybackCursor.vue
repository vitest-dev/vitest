<script setup lang="ts">
import type { TracePlaybackCursorState } from '~/composables/trace-playback'

defineProps<{
  cursor: TracePlaybackCursorState
  zoom: number
}>()
</script>

<template>
  <span
    v-for="click of cursor.clicks"
    :key="click.id"
    data-testid="trace-playback-click"
    class="trace-click"
    :style="{
      left: `${click.x * zoom}px`,
      top: `${click.y * zoom}px`,
      animationDuration: `${click.duration}ms`,
    }"
  />
  <div
    v-if="cursor.visible"
    data-testid="trace-playback-cursor"
    class="trace-cursor"
    :style="{
      transform: `translate(${cursor.x * zoom}px, ${cursor.y * zoom}px)`,
      transitionDuration: `${cursor.duration}ms`,
    }"
  >
    <svg
      :key="cursor.pressId"
      class="trace-cursor-pointer"
      :class="{ 'trace-cursor-press': cursor.pressId }"
      :style="{ animationDuration: `${cursor.pressDuration}ms` }"
      width="24"
      height="24"
      viewBox="0 0 24 24"
    >
      <path
        d="M3 2 L3 19 L7.5 14.8 L10.4 21.3 L13.4 20 L10.6 13.6 L16.8 13.6 Z"
        fill="white"
        stroke="black"
        stroke-width="1.5"
        stroke-linejoin="round"
      />
    </svg>
  </div>
</template>

<style scoped>
.trace-cursor {
  position: absolute;
  top: 0;
  left: 0;
  z-index: 1;
  pointer-events: none;
  transition-property: transform;
  transition-timing-function: cubic-bezier(0.2, 1, 0.2, 1);
}
.trace-cursor-pointer {
  display: block;
  margin: -2px 0 0 -3px;
  transform-origin: 3px 2px;
  filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.4));
}
.trace-cursor-press {
  animation: trace-cursor-press 300ms ease-in-out;
}
.trace-click,
.trace-click::after {
  position: absolute;
  border-radius: 50%;
  pointer-events: none;
}
.trace-click {
  z-index: 1;
  width: 44px;
  height: 44px;
  margin: -22px 0 0 -22px;
  background: radial-gradient(circle, rgba(59, 130, 246, 0.55), rgba(59, 130, 246, 0.25) 70%);
  animation: trace-click-bubble 700ms ease-out forwards;
}
.trace-click::after {
  content: '';
  inset: 0;
  border: 2px solid #3b82f6;
  animation-name: trace-click-ring;
  animation-duration: inherit;
  animation-timing-function: ease-out;
  animation-fill-mode: forwards;
}
@keyframes trace-cursor-press {
  50% {
    transform: scale(0.8);
  }
}
@keyframes trace-click-bubble {
  0% {
    transform: scale(0);
    opacity: 1;
  }
  30% {
    transform: scale(1.15);
  }
  50% {
    transform: scale(0.95);
    opacity: 0.9;
  }
  100% {
    transform: scale(1);
    opacity: 0;
  }
}
@keyframes trace-click-ring {
  from {
    transform: scale(0.6);
    opacity: 1;
  }
  to {
    transform: scale(2);
    opacity: 0;
  }
}
</style>
