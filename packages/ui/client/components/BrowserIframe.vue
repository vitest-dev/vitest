<script setup lang="ts">
import { useElementSize } from '@vueuse/core'
import { Dropdown, vClosePopper } from 'floating-vue'
import { computed, useTemplateRef } from 'vue'
import { viewport } from '~/composables/browser'
import { browserState } from '~/composables/client'
import {
  detailsPanelVisible,
  detailsPosition,
  panels,
  showNavigationPanel,
  updateBrowserPanel,
} from '~/composables/navigation'
import IconButton from './IconButton.vue'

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

const { width, height } = useElementSize(useTemplateRef('tester-ui'))
const scale = computed(() =>
  Math.floor(Math.min(1, width.value / viewport.value[0], height.value / viewport.value[1]) * 100),
)
</script>

<template>
  <div id="browser-frame" class="h-full flex flex-col">
    <div class="panel-header overflow-x-auto">
      <IconButton
        v-show="panels.navigation <= 15"
        v-tooltip.bottom="'Show Navigation Panel'"
        title="Show Navigation Panel"
        class="rotate-180"
        icon="i-carbon:side-panel-close"
        @click="showNavigationPanel()"
      />
      <span class="i-carbon:application-web text-lg text-$accent shrink-0" />
      <span class="flex-1 truncate font-semibold">Browser UI</span>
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
      <IconButton
        v-show="detailsPosition === 'right' && !detailsPanelVisible"
        v-tooltip.bottom="'Show Details Panel'"
        title="Show Details Panel"
        icon="i-carbon:side-panel-close"
        @click="detailsPanelVisible = true"
      />
    </div>
    <div class="preview-canvas">
      <div id="tester-ui" ref="tester-ui">Select a test to run</div>
    </div>
  </div>
</template>

<style scoped>
#tester-ui {
  height: 100%;
  container-type: size;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--muted);
  font-size: 13px;
}

#tester-ui :deep(iframe) {
  flex: none;
  /* Center the orchestrator's inline scale transform. */
  transform-origin: center !important;
}
</style>
