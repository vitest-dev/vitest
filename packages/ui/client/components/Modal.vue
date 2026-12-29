<script setup lang="ts">
import { computed } from 'vue'

const { direction = 'bottom' } = defineProps<{
  direction?: string
}>()

const modelValue = defineModel<boolean>({ default: false })

const positionClass = computed(() => {
  switch (direction) {
    case 'bottom':
      return 'bottom-0 left-0 right-0 border-t'
    case 'top':
      return 'top-0 left-0 right-0 border-b'
    case 'left':
      return 'bottom-0 left-0 top-0 border-r'
    case 'right':
      return 'bottom-0 top-0 right-0 border-l'
    case 'center':
      return 'inset-0 sm:inset-4 lg:inset-6 sm:rounded-xl sm:border shadow-xl'
    default:
      return ''
  }
})

const transform = computed(() => {
  switch (direction) {
    case 'bottom':
      return 'translateY(100%)'
    case 'top':
      return 'translateY(-100%)'
    case 'left':
      return 'translateX(-100%)'
    case 'right':
      return 'translateX(100%)'
    case 'center':
      return 'scale(0.98)'
    default:
      return ''
  }
})

const closeModal = () => (modelValue.value = false)
</script>

<template>
  <div
    class="fixed inset-0 z-40"
    :inert="!modelValue"
    :class="{ 'pointer-events-none': !modelValue }"
  >
    <div
      class="inset-0 absolute transition-opacity ease-out"
      :class="[
        direction === 'center'
          ? 'bg-black/30 dark:bg-black/60 backdrop-blur-2px duration-200'
          : 'bg-base duration-500',
        { 'opacity-0': !modelValue, 'opacity-50': modelValue && direction !== 'center' },
      ]"
      @click="closeModal"
    />
    <div
      class="bg-base border-base absolute transition-all duration-200 ease-out scrolls"
      :class="[positionClass, { 'invisible opacity-0': !modelValue && direction === 'center' }]"
      :style="modelValue ? {} : { transform }"
    >
      <slot />
    </div>
  </div>
</template>
