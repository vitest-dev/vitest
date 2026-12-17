<script setup lang="ts">
import type { RunnerTestCase } from 'vitest'
import { computed } from 'vue'
import { getAttachmentUrl, openPlaywrightTrace, sanitizeFilePath } from '~/composables/attachments'
import { config } from '~/composables/client'
import { getFailureReport } from '~/composables/failures'
import { getLocationString, openLocation } from '~/composables/location'
import AnnotationAttachmentImage from '../AnnotationAttachmentImage.vue'
import Artifacts from '../artifacts/Artifacts.vue'
import FailureScreenshot from '../FailureScreenshot.vue'
import ReportStatus from './ReportStatus.vue'
import ViewReportError from './ViewReportError.vue'
import ViewTestFailures from './ViewTestFailures.vue'

const props = defineProps<{
  test: RunnerTestCase
}>()

const failed = computed(() => {
  if (!props.test.result || !props.test.result.errors?.length) {
    return null
  }
  return props.test
})

const failureReport = computed(() => getFailureReport(props.test))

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
  <div class="scrolls h-full">
    <div v-if="failed">
      <div class="result-block text-fail">
        <FailureScreenshot :task="test" />
        <template v-if="test.result?.errors && config.root">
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
    </div>
    <ReportStatus v-else :task="test" />
    <template v-if="test.annotations.length">
      <h1 class="m-3 font-medium text-sm">Test Annotations</h1>
      <div
        v-for="annotation of test.annotations"
        :key="annotation.type + annotation.message"
        class="result-block text-warn"
        role="note"
      >
        <div class="flex gap-2 items-center justify-between overflow-hidden">
          <div class="flex gap-2 overflow-hidden">
            <span class="badge truncate">{{ annotation.type }}</span>
            <button
              v-if="annotation.type === 'traces' && annotation.attachment"
              class="flex gap-1 items-center hover:underline cursor-pointer"
              type="button"
              aria-label="Open trace"
              @click="openPlaywrightTrace(annotation.attachment)"
            >
              <span class="i-carbon:launch block" />
              Open
            </button>
            <a
              v-if="
                annotation.attachment && !annotation.attachment.contentType?.startsWith('image/')
              "
              class="flex gap-1 items-center hover:underline cursor-pointer"
              :href="getAttachmentUrl(annotation.attachment)"
              :download="sanitizeFilePath(annotation.message, annotation.attachment.contentType)"
            >
              <span class="i-carbon:download block" />
              Download
            </a>
          </div>
          <div>
            <span
              v-if="annotation.location && annotation.location.file === test.file.filepath"
              v-tooltip.bottom="'Open in Editor'"
              title="Open in Editor"
              class="flex gap-1 text-xs font-mono hover:underline cursor-pointer ws-nowrap"
              @click="openLocation(test, annotation.location)"
            >
              {{ getLocationString(annotation.location) }}
            </span>
            <span
              v-else-if="annotation.location && annotation.location.file !== test.file.filepath"
              class="flex gap-1 text-xs font-mono ws-nowrap"
            >
              {{ getLocationString(annotation.location) }}
            </span>
          </div>
        </div>

        <div class="scrolls mt-2 text-$color-text" data-testid="task-error">
          {{ annotation.message }}
        </div>

        <AnnotationAttachmentImage :annotation="annotation" />
      </div>
    </template>
    <Artifacts :test="test" />
    <template v-if="meta.length">
      <h1 class="m-3 font-medium text-sm">Test Meta</h1>
      <div
        class="grid grid-cols-1 md:grid-cols-[200px_1fr] gap-2 border border-base text-13px px-3 py-2 m-3 rounded-md overflow-hidden"
      >
        <template v-for="[name, content] of meta" :key="name">
          <div class="font-bold ws-nowrap truncate py-2">
            {{ name }}
          </div>
          <pre class="overflow-auto bg-active rounded p-2">{{ content }}</pre>
        </template>
      </div>
    </template>
  </div>
</template>
