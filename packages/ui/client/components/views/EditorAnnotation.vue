<script setup lang="ts">
import type { TestAnnotation } from 'vitest'
import { computed } from 'vue'
import { getAnnotationAppearance, isImageAnnotation } from '~/utils/annotation'
import AnnotationActions from '../AnnotationActions.vue'
import AnnotationAttachmentImage from '../AnnotationAttachmentImage.vue'

const { annotation } = defineProps<{ annotation: TestAnnotation }>()

const appearance = computed(() => getAnnotationAppearance(annotation.type))
</script>

<template>
  <div
    role="note"
    class="annotation flex flex-wrap items-center gap-2 font-sans text-13px"
    :class="appearance.color"
  >
    <div class="flex items-start gap-2 min-w-0">
      <span :class="appearance.icon" class="shrink-0 mt-0.5 text-base" aria-hidden="true" />
      <div class="flex min-w-0 gap-1.5">
        <span class="type">{{ annotation.type }}: </span>
        <span class="text-$color-text whitespace-pre-wrap">{{ annotation.message }}</span>
      </div>
    </div>
    <template v-if="annotation.attachment?.path || annotation.attachment?.body">
      <AnnotationAttachmentImage
        v-if="isImageAnnotation(annotation)"
        :annotation="annotation"
        compact
      />
      <AnnotationActions v-else :annotation="annotation" />
    </template>
  </div>
</template>

<style scoped>
.annotation {
  width: fit-content;
  margin: 3px 6px 5px 4px;
  padding: 4px 8px;
  border-radius: 4px;
  border-inline-start: 2px solid currentColor;
  background: color-mix(in srgb, currentColor 7%, transparent);
  overflow-wrap: anywhere;
  line-height: 20px;
}

.type {
  @apply shrink-0 max-w-32 font-mono font-medium text-xs leading-5;
}

.annotation :deep(:is(button, a[download])) {
  @apply border-l border-base pl-2 text-xs;
}
</style>
