<script setup lang="ts">
import ProgressBar from '~/components/ProgressBar.vue'
import { runSeeds, unhandledErrors } from '~/composables/client/state'
import { explorerTree } from '~/composables/explorer'
import ErrorEntry from './ErrorEntry.vue'

const { summary } = explorerTree
</script>

<template>
  <div data-testid="test-files-entry" class="border border-base rounded-md bg-base p-4 text-13px">
    <div class="flex flex-wrap gap-2 items-center">
      <span class="i-carbon:document text-lg text-muted" />
      <span class="font-medium">Files</span>
      <span class="badge" data-testid="num-files">{{ summary.files }}</span>
      <div class="flex items-center gap-1.5 ml-auto text-muted">
        <span class="i-carbon:timer text-base" />
        Time
        <span class="font-mono text-$color-text" data-testid="run-time">{{ summary.time }}</span>
      </div>
    </div>
    <ProgressBar class="h-1.5 rounded-sm my-3 gap-0.5" />
    <div class="flex flex-wrap gap-x-4 gap-y-1 text-xs">
      <span v-if="summary.filesSuccess" class="text-pass"> {{ summary.filesSuccess }} Pass </span>
      <span v-if="summary.filesFailed" class="text-fail"> {{ summary.filesFailed }} Fail </span>
      <span v-if="summary.filesSkipped" class="text-skip"> {{ summary.filesSkipped }} Skip </span>
      <span v-if="summary.filesTodo" class="text-skip"> {{ summary.filesTodo }} Todo </span>
      <span v-if="summary.filesRunning" class="text-warn">
        {{ summary.filesRunning }} Running
      </span>
      <span v-if="summary.filesSnapshotFailed" class="text-fail">
        {{ summary.filesSnapshotFailed }} Snapshot Fail
      </span>
      <span v-if="unhandledErrors.length" class="text-fail">
        {{ unhandledErrors.length }} {{ unhandledErrors.length === 1 ? 'Error' : 'Errors' }}
      </span>
      <span v-if="runSeeds.length" class="flex items-center gap-1.5 ml-auto text-muted">
        <span class="i-carbon:shuffle shrink-0" />
        {{ runSeeds.length > 1 ? 'Seeds' : 'Seed' }}
        <span class="font-mono break-all" data-testid="run-seed">{{ runSeeds.join(', ') }}</span>
      </span>
    </div>
  </div>
  <div v-if="unhandledErrors.length" class="result-block !m-0 text-fail">
    <h3 class="flex items-center gap-2 font-medium">
      <span class="i-carbon:warning-alt text-base" />
      Unhandled Errors
    </h3>
    <p class="text-muted my-2" data-testid="unhandled-errors">
      Vitest caught {{ unhandledErrors.length }} error{{ unhandledErrors.length > 1 ? 's' : '' }}
      during the test run. This might cause false positive tests. Resolve unhandled errors to make
      sure your tests are not affected.
    </p>
    <details data-testid="unhandled-errors-details" class="scrolls open:max-h-52">
      <summary class="font-medium cursor-pointer">Errors</summary>
      <ErrorEntry v-for="(e, idx) in unhandledErrors" :key="idx" :error="e" />
    </details>
  </div>
</template>
