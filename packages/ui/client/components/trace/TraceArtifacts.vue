<script setup lang="ts">
import type { RunnerTestCase } from 'vitest'
import { computed } from 'vue'
import { getTraceAttemptMap, openTrace } from '~/composables/trace-view'

const props = defineProps<{
  test: RunnerTestCase
}>()

const hasTrace = computed(() => getTraceAttemptMap(props.test.artifacts).size > 0)
</script>

<template>
  <button
    v-if="hasTrace"
    data-testid="trace-open-button"
    type="button"
    class="m-3 flex items-center gap-2 rounded-md border border-base px-3 py-1.5 text-13px text-$accent hover:bg-$accent-soft"
    @click="openTrace(test)"
  >
    <span class="i-carbon:play-outline block" />
    Open trace viewer
  </button>
</template>
