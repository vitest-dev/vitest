<script setup lang="ts">
import type { RunnerTask, RunnerTestFile, RunnerTestSuite } from 'vitest'
import { computed } from 'vue'
import { config } from '~/composables/client'
import { getFailureReport } from '~/composables/failures'
import { clickOnTask } from '~/composables/navigation'
import FailureScreenshot from '../FailureScreenshot.vue'
import ReportSection from './ReportSection.vue'
import ReportStatus from './ReportStatus.vue'
import ViewReportError from './ViewReportError.vue'
import ViewTestFailures from './ViewTestFailures.vue'

const props = defineProps<{
  suite: RunnerTestFile | RunnerTestSuite
}>()

type LeveledTask = RunnerTask & {
  level: number
}

function collectFailed(task: RunnerTask, level: number): LeveledTask[] {
  if (task.result?.state !== 'fail') {
    return []
  }

  if (task.type === 'test') {
    return [{ ...task, level }]
  } else {
    return [{ ...task, level }, ...task.tasks.flatMap((t) => collectFailed(t, level + 1))]
  }
}

const failed = computed(() => {
  const suite = props.suite
  const failedFlatMap = suite.tasks.flatMap((t) => collectFailed(t, 0))
  // prepend suite level errors as same indent level as children errors
  if (suite.result?.errors?.length) {
    const taskError: LeveledTask = {
      ...suite,
      level: 0,
      tasks: [],
    }
    failedFlatMap.unshift(taskError)
  }
  return failedFlatMap
})

const failureReports = computed(
  () =>
    new Map(
      failed.value.map((task) => [
        task.id,
        task.type === 'test' ? getFailureReport(task) : undefined,
      ]),
    ),
)
const failureCount = computed(() =>
  failed.value.reduce(
    (count, task) =>
      count +
      (failureReports.value.get(task.id)?.failures.length ?? task.result?.errors?.length ?? 0),
    0,
  ),
)
</script>

<template>
  <div class="scrolls report-panel">
    <ReportSection
      v-if="failed.length"
      title="Failures"
      icon="i-carbon:close-outline"
      :count="failureCount"
    >
      <div
        v-for="task of failed"
        :id="task.id"
        :key="task.id"
        :style="{ marginInlineStart: `min(25%, ${task.level}rem)` }"
      >
        <h3
          v-if="task.type === 'suite' && !task.result?.errors?.length"
          class="flex items-center gap-2 text-13px font-medium mt-1"
        >
          <span class="i-carbon:layers text-muted text-base shrink-0" />
          {{ task.name }}
        </h3>
        <div v-else class="result-block text-fail">
          <div class="flex gap-2 items-center font-medium">
            <span class="i-carbon:close-outline text-base shrink-0" />
            <button
              v-if="task.type === 'test'"
              type="button"
              class="inline-flex items-center gap-1.5 text-left break-words hover:underline"
              title="Open test report"
              @click="clickOnTask(task)"
            >
              {{ task.name }}
              <span class="i-carbon:arrow-right shrink-0 opacity-70" aria-hidden="true" />
            </button>
            <span v-else>{{ task.name }}</span>
            <FailureScreenshot :task="task" />
          </div>
          <template v-if="task.result?.errors && config.root">
            <ViewTestFailures
              v-if="task.type === 'test' && failureReports.get(task.id)"
              :test="task"
              :report="failureReports.get(task.id)!"
              :root="config.root"
            />
            <template v-else>
              <ViewReportError
                v-for="(error, idx) of task.result.errors"
                :key="idx"
                :error="error"
                :filename="task.file.name"
                :root="config.root"
                :file-id="task.file.id"
              />
            </template>
          </template>
        </div>
      </div>
    </ReportSection>
    <ReportStatus v-else :task="suite" />
  </div>
</template>
