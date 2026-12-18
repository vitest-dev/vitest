<script setup lang="ts">
import type { ImageAnnotation } from '~/utils/annotation'
import { computed, onMounted, ref, useTemplateRef } from 'vue'
import {
  internalOrExternalUrl,
  isExternalAttachment,
  sanitizeFilePath,
} from '~/composables/attachments'
import IconButton from './IconButton.vue'

const props = defineProps<{
  images: ImageAnnotation[]
  initialIndex: number
}>()

defineEmits<{ close: [] }>()

const dialog = useTemplateRef('dialog')
const index = ref(props.initialIndex)
const current = computed(() => props.images[index.value])
const href = computed(() => internalOrExternalUrl(current.value.attachment))
const inline = computed(() => href.value.startsWith('data:'))

function move(offset: number) {
  index.value = (index.value + offset + props.images.length) % props.images.length
}

onMounted(() => dialog.value?.showModal())
</script>

<template>
  <Teleport to="body">
    <dialog
      ref="dialog"
      aria-label="Image preview"
      class="viewer m-auto overflow-hidden border border-base rounded-xl bg-base text-$color-text shadow-xl"
      @close="$emit('close')"
      @click.self="dialog?.close()"
      @keydown.left.prevent="move(-1)"
      @keydown.right.prevent="move(1)"
    >
      <div class="h-full flex flex-col">
        <header class="panel-header">
          <span class="i-carbon:image text-$accent text-lg shrink-0" />
          <span class="flex-1 truncate" :title="current.message" aria-live="polite">{{
            current.message
          }}</span>
          <div v-if="images.length > 1" class="flex items-center gap-1 text-base">
            <IconButton icon="i-carbon:chevron-left" title="Previous image" @click="move(-1)" />
            <span class="font-mono text-xs text-muted">{{ index + 1 }} / {{ images.length }}</span>
            <IconButton icon="i-carbon:chevron-right" title="Next image" @click="move(1)" />
          </div>
          <a
            :href="href"
            target="_blank"
            rel="noopener noreferrer"
            :download="
              inline ? sanitizeFilePath(current.message, current.attachment.contentType) : undefined
            "
            :title="inline ? 'Download original' : 'Open original in new tab'"
            :aria-label="inline ? 'Download original' : 'Open original in new tab'"
            class="flex items-center justify-center w-6 h-6 rounded text-base text-muted hover:bg-active"
          >
            <span :class="inline ? 'i-carbon:download' : 'i-carbon:launch'" />
          </a>
          <IconButton
            icon="i-carbon:close"
            title="Close image preview"
            class="text-lg"
            autofocus
            @click="dialog?.close()"
          />
        </header>
        <div class="preview-canvas flex" @click.self="dialog?.close()">
          <img
            :key="index"
            :src="href"
            :alt="current.message || 'Annotation image'"
            :referrerpolicy="isExternalAttachment(current.attachment) ? 'no-referrer' : undefined"
            class="preview-frame m-auto max-w-full max-h-full object-contain"
          />
        </div>
      </div>
    </dialog>
  </Teleport>
</template>

<style scoped>
.viewer {
  width: min(92vw, 1440px);
  height: 90dvh;
}

.viewer::backdrop {
  background: rgb(0 0 0 / 55%);
  backdrop-filter: blur(2px);
}
</style>
