<script setup lang="ts">
import type { RunnerTask, RunnerTestFile, RunnerTestSuite } from 'vitest'
import { computed } from 'vue'
import { config } from '~/composables/client'
import { getFailureReport } from '~/composables/failures'
import FailureScreenshot from '../FailureScreenshot.vue'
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
</script>

<template>
  <div class="scrolls h-full">
    <template v-if="failed.length">
      <div v-for="task of failed" :id="task.id" :key="task.id">
        <div
          class="result-block text-fail"
          :style="{
            'margin-left': `min(25%, ${task.level + 0.75}rem)`,
          }"
        >
          <div class="flex gap-2 items-center font-medium">
            <span class="i-carbon:close-outline text-base shrink-0" />
            <span>{{ task.name }}</span>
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
    </template>
    <ReportStatus v-else :task="suite" />
  </div>
</template>
