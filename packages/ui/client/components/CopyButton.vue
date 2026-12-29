<script setup lang="ts">
import { useClipboard } from '@vueuse/core'
import IconButton from './IconButton.vue'

defineProps<{ text: string; label: string }>()
const { copy, copied } = useClipboard({ legacy: true })
</script>

<template>
  <IconButton
    v-tooltip="copied ? 'Copied' : label"
    :title="label"
    :icon="copied ? 'i-carbon:checkmark' : 'i-carbon:copy'"
    class="text-base"
    :class="copied ? 'text-pass' : 'text-muted'"
    @click="copy(text)"
  />
</template>
