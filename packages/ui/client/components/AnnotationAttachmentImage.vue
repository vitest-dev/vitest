<script setup lang="ts">
import type { ImageAnnotation } from '~/utils/annotation'
import { computed, ref, watch } from 'vue'
import { internalOrExternalUrl, isExternalAttachment } from '~/composables/attachments'
import AnnotationImageViewer from './AnnotationImageViewer.vue'

const props = defineProps<{
  annotation: ImageAnnotation
  images?: ImageAnnotation[]
  compact?: boolean
}>()

const href = computed(() => internalOrExternalUrl(props.annotation.attachment))
const open = ref(false)
watch(
  () => props.annotation,
  () => {
    open.value = false
  },
)
</script>

<template>
  <a
    target="_blank"
    rel="noopener"
    aria-haspopup="dialog"
    class="group relative block max-w-full shrink-0 rounded-md overflow-hidden border border-base bg-base hover:border-current cursor-zoom-in"
    :class="compact ? 'w-24 h-18' : 'w-48 h-28'"
    :href="href"
    :referrerPolicy="isExternalAttachment(annotation.attachment) ? 'no-referrer' : undefined"
    @click.left.exact.prevent="open = true"
  >
    <img
      :src="href"
      :alt="annotation.message || 'View image'"
      class="w-full h-full object-contain"
    />
    <span
      class="absolute bottom-1 right-1 flex p-1 rounded bg-black/65 text-white opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
    >
      <span class="i-carbon:zoom-in text-sm" aria-hidden="true" />
    </span>
  </a>
  <AnnotationImageViewer
    v-if="open"
    :images="images || [annotation]"
    :initial-index="images?.indexOf(annotation) ?? 0"
    @close="open = false"
  />
</template>
