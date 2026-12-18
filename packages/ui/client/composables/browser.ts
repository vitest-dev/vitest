import { ref, watch } from 'vue'

export const viewport = ref<[number, number]>([414, 896])
export const iframeRunning = ref(false)
export const iframeTest = ref<{ testId: string; attemptKey: string }>()

watch(
  [viewport],
  () => {
    document.body.style.setProperty('--viewport-width', `${viewport.value[0]}px`)
    document.body.style.setProperty('--viewport-height', `${viewport.value[1]}px`)
  },
  { immediate: true, flush: 'sync' },
)
