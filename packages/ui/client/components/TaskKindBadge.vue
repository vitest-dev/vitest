<script setup lang="ts">
import type { TaskTreeNodeType } from '~/composables/explorer/types'

defineProps<{ kind: TaskTreeNodeType }>()

const kinds = {
  file: { icon: 'i-carbon:document', label: 'File' },
  suite: { icon: 'i-carbon:layers', label: 'Suite' },
  test: { icon: 'i-carbon:chemistry', label: 'Test' },
}
</script>

<template>
  <span class="badge inline-flex items-center gap-1 shrink-0 text-$accent">
    <span :class="kinds[kind].icon" class="text-13px" aria-hidden="true" />
    {{ kinds[kind].label }}
  </span>
</template>
