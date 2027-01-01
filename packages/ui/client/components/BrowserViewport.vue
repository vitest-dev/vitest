<script setup lang="ts">
import { useElementSize } from '@vueuse/core'
import { Dropdown, vClosePopper } from 'floating-vue'
import { computed } from 'vue'
import { viewport } from '~/composables/browser'
import { browserState } from '~/composables/client'
import { updateBrowserPanel } from '~/composables/navigation'

const props = defineProps<{ container: HTMLElement | null }>()

const presets = [
  { name: 'Small mobile', icon: 'i-carbon:mobile', width: 320, height: 568 },
  { name: 'Large mobile', icon: 'i-carbon:mobile-add', width: 414, height: 896 },
  { name: 'Tablet', icon: 'i-carbon:tablet', width: 834, height: 1112 },
]
const configured = browserState?.config.browser.viewport
if (
  configured &&
  !presets.some((p) => p.width === configured.width && p.height === configured.height)
) {
  presets.unshift({ name: 'Configured', icon: 'i-carbon:screen', ...configured })
}

const currentPreset = computed(() =>
  presets.find((p) => p.width === viewport.value[0] && p.height === viewport.value[1]),
)

function changeViewport(width: number, height: number) {
  viewport.value = [width, height]
  if (browserState?.provider === 'webdriverio') {
    updateBrowserPanel()
  }
}

const { width, height } = useElementSize(() => props.container)
const scale = computed(() =>
  Math.round(Math.min(1, width.value / viewport.value[0], height.value / viewport.value[1]) * 100),
)
</script>

<template>
  <Dropdown placement="bottom-end">
    <button type="button" aria-label="Browser viewport" class="preview-control font-mono">
      <span :class="currentPreset?.icon || 'i-carbon:screen'" class="text-base text-muted" />
      {{ viewport[0] }} × {{ viewport[1] }}
      <span class="i-carbon:chevron-down text-muted" />
    </button>
    <template #popper>
      <div class="grid gap-0.5 py-1">
        <button
          v-for="preset in presets"
          :key="preset.name"
          v-close-popper
          type="button"
          class="flex items-center gap-2 text-13px rounded-md px-2 py-1.5"
          :class="preset === currentPreset ? 'bg-$accent-soft text-$accent' : 'hover:bg-active'"
          :aria-pressed="preset === currentPreset"
          @click="changeViewport(preset.width, preset.height)"
        >
          <span :class="preset.icon" class="text-base" />
          {{ preset.name }}
          <span class="font-mono text-xs text-muted ml-auto pl-3"
            >{{ preset.width }} × {{ preset.height }}</span
          >
        </button>
      </div>
    </template>
  </Dropdown>
  <span v-tooltip.bottom="'Scaled to fit the browser panel'" class="badge text-muted"
    >{{ scale }}%</span
  >
</template>
