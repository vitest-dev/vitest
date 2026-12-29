<script setup lang="ts">
import type { RunnerTestCase, TestArtifact } from 'vitest'
import type { Component } from 'vue'
import { computed } from 'vue'
import { getLocationString, openLocation } from '~/composables/location'
import { openTrace } from '~/composables/trace-view'
import ReportSection from '../views/ReportSection.vue'
import VisualRegression from './visual-regression/VisualRegression.vue'

const { test } = defineProps<{ test: RunnerTestCase }>()
const hasTrace = computed(() =>
  test.artifacts.some((artifact) => artifact.type === 'internal:browserTrace'),
)

interface HandledArtifact {
  artifact: TestArtifact
  component?: Component
  props: object
}

type ComponentProps<T> = T extends new (...args: any) => { $props: infer P }
  ? NonNullable<P>
  : T extends (props: infer P, ...args: any) => any
    ? P
    : object

const handledArtifacts = computed<readonly HandledArtifact[]>(() => {
  const handledArtifacts: HandledArtifact[] = []

  for (const artifact of test.artifacts) {
    switch (artifact.type) {
      case 'internal:toMatchScreenshot': {
        if (artifact.kind === 'visual-regression') {
          handledArtifacts.push({
            artifact,
            component: VisualRegression,
            props: { regression: artifact } satisfies ComponentProps<typeof VisualRegression>,
          })
        }

        continue
      }
    }
  }

  return handledArtifacts
})
</script>

<template>
  <ReportSection
    v-if="hasTrace || handledArtifacts.length"
    title="Artifacts"
    icon="i-carbon:attachment"
    :count="handledArtifacts.length + (hasTrace ? 1 : 0)"
  >
    <button
      v-if="hasTrace"
      data-testid="trace-open-button"
      type="button"
      class="self-start flex items-center gap-2 rounded-md border border-base px-3 py-1.5 text-13px text-$accent hover:bg-$accent-soft"
      @click="openTrace(test)"
    >
      <span class="i-carbon:timeline text-base" />
      Open trace viewer
    </button>
    <div
      v-for="({ artifact, component, props }, index) of handledArtifacts"
      :key="artifact.type + index"
      class="result-block text-warn"
      role="note"
    >
      <div class="flex gap-2 items-center justify-between overflow-hidden">
        <div>
          <span
            v-if="artifact.location && artifact.location.file === test.file.filepath"
            v-tooltip.bottom="'Open in Editor'"
            title="Open in Editor"
            class="flex gap-1 text-xs font-mono hover:underline cursor-pointer ws-nowrap"
            @click="openLocation(test, artifact.location)"
          >
            {{ getLocationString(artifact.location) }}
          </span>
          <span
            v-else-if="artifact.location && artifact.location.file !== test.file.filepath"
            class="flex gap-1 text-xs font-mono ws-nowrap"
          >
            {{ getLocationString(artifact.location) }}
          </span>
        </div>
      </div>
      <component :is="component" v-bind="props" />
    </div>
  </ReportSection>
</template>
