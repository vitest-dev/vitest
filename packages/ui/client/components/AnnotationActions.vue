<script setup lang="ts">
import type { TestAnnotation } from 'vitest'
import { getAttachmentUrl, openPlaywrightTrace, sanitizeFilePath } from '~/composables/attachments'

defineProps<{ annotation: TestAnnotation }>()
</script>

<template>
  <template v-if="annotation.attachment">
    <button
      v-if="annotation.type === 'traces'"
      class="flex gap-1 items-center hover:underline"
      type="button"
      aria-label="Open trace"
      @click="openPlaywrightTrace(annotation.attachment)"
    >
      <span class="i-carbon:launch" />
      Open
    </button>
    <a
      class="flex gap-1 items-center hover:underline"
      :href="getAttachmentUrl(annotation.attachment)"
      :download="sanitizeFilePath(annotation.message, annotation.attachment.contentType)"
    >
      <span class="i-carbon:download" />
      Download
    </a>
  </template>
</template>
