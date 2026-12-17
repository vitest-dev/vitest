<script setup lang="ts">
import type { RunnerTestCase } from 'vitest'
import { computed } from 'vue'
import { config } from '~/composables/client'
import { getFailureReport } from '~/composables/failures'
import { getLocationString, openLocation } from '~/composables/location'
import { getAnnotationAppearance, isImageAnnotation } from '~/utils/annotation'
import AnnotationActions from '../AnnotationActions.vue'
import AnnotationAttachmentImage from '../AnnotationAttachmentImage.vue'
import Artifacts from '../artifacts/Artifacts.vue'
import FailureScreenshot from '../FailureScreenshot.vue'
import ReportSection from './ReportSection.vue'
import ReportStatus from './ReportStatus.vue'
import ViewReportError from './ViewReportError.vue'
import ViewTestFailures from './ViewTestFailures.vue'

const props = defineProps<{
  test: RunnerTestCase
}>()

const failureReport = computed(() => getFailureReport(props.test))
const annotations = computed(() =>
  props.test.annotations.map((annotation) => ({
    annotation,
    ...getAnnotationAppearance(annotation.type),
  })),
)
const images = computed(() => props.test.annotations.filter(isImageAnnotation))

// filter out internal TaskMeta
// packages/vitest/src/types/global.ts
const kWellKnownMeta = new Set(['benchmark', 'typecheck', '__vitest_label__'])
const meta = computed(() => {
  return Object.entries(props.test.meta).filter(([name]) => {
    return !kWellKnownMeta.has(name)
  })
})
</script>

<template>
  <div class="scrolls report-panel">
    <ReportSection
      v-if="test.result?.errors?.length"
      title="Failures"
      icon="i-carbon:close-outline"
      :count="failureReport?.failures.length ?? test.result.errors.length"
    >
      <div class="result-block text-fail">
        <FailureScreenshot :task="test" />
        <template v-if="config.root">
          <ViewTestFailures
            v-if="failureReport"
            :test="test"
            :report="failureReport"
            :root="config.root"
          />
          <template v-else>
            <ViewReportError
              v-for="(error, idx) of test.result.errors"
              :key="idx"
              :file-id="test.file.id"
              :error="error"
              :filename="test.file.name"
              :root="config.root"
            />
          </template>
        </template>
      </div>
    </ReportSection>
    <ReportStatus v-else :task="test" />
    <ReportSection
      v-if="annotations.length"
      title="Annotations"
      icon="i-carbon:document-comment"
      :count="annotations.length"
    >
      <div
        v-for="({ annotation, color, icon }, index) in annotations"
        :key="index"
        class="result-block annotation flex items-start gap-3"
        :class="color"
        role="note"
      >
        <div class="min-w-0 flex-1">
          <div class="flex flex-wrap items-center gap-2">
            <span class="badge inline-flex items-center gap-1 max-w-full">
              <span :class="icon" class="shrink-0 text-sm" aria-hidden="true" />
              <span class="truncate">{{ annotation.type }}</span>
            </span>
            <button
              v-if="annotation.location && annotation.location.file === test.file.filepath"
              v-tooltip.bottom="'Open in Editor'"
              type="button"
              title="Open in Editor"
              class="truncate text-xs text-muted font-mono hover:underline hover:text-$accent"
              @click="openLocation(test, annotation.location)"
            >
              {{ getLocationString(annotation.location) }}
            </button>
            <span v-else-if="annotation.location" class="truncate text-xs text-muted font-mono">
              {{ getLocationString(annotation.location) }}
            </span>
          </div>
          <div
            class="mt-2 text-$color-text whitespace-pre-wrap break-words"
            data-testid="task-error"
          >
            {{ annotation.message }}
          </div>
          <div
            v-if="annotation.attachment && !isImageAnnotation(annotation)"
            class="flex gap-3 mt-2 text-xs"
          >
            <AnnotationActions :annotation="annotation" />
          </div>
        </div>
        <AnnotationAttachmentImage
          v-if="isImageAnnotation(annotation)"
          :annotation="annotation"
          :images="images"
        />
      </div>
    </ReportSection>
    <Artifacts :test="test" />
    <ReportSection
      v-if="meta.length"
      title="Metadata"
      icon="i-carbon:data-structured"
      :count="meta.length"
    >
      <dl class="border border-base rounded-md overflow-hidden text-xs font-mono">
        <div
          v-for="[name, content] of meta"
          :key="name"
          class="metadata-row grid gap-2 px-3 py-2 border-base"
        >
          <dt class="text-muted break-all">{{ name }}</dt>
          <dd class="min-w-0"><pre class="scrolls">{{ content }}</pre></dd>
        </div>
      </dl>
    </ReportSection>
  </div>
</template>

<style scoped>
.metadata-row {
  grid-template-columns: minmax(0, 25%) minmax(0, 1fr);
}

.metadata-row + .metadata-row {
  border-top-width: 1px;
}

@container (max-width: 520px) {
  .annotation {
    flex-direction: column;
    align-items: stretch;
  }

  .metadata-row {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
