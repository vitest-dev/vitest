<script setup lang="ts">
import { useDebounceFn } from '@vueuse/core'
import { Pane, Splitpanes } from 'splitpanes'
import { computed } from 'vue'
import ClosedDetailsHeader from '~/components/ClosedDetailsHeader.vue'
import ConnectionOverlay from '~/components/ConnectionOverlay.vue'
import Coverage from '~/components/Coverage.vue'
import Dashboard from '~/components/Dashboard.vue'
import FileDetails from '~/components/FileDetails.vue'
import Navigation from '~/components/Navigation.vue'
import NavigationRail from '~/components/NavigationRail.vue'
import ProgressBar from '~/components/ProgressBar.vue'
import TraceViewPane from '~/components/trace/TraceViewPane.vue'
import { browserState } from '~/composables/client'
import {
  compactLayout,
  detailSizes,
  detailsPanelVisible,
  detailsPosition,
  disablePanelDetailsResizing,
  explorerVisible,
  hideDetailsPanel,
  initializeNavigation,
  mainSizes,
  panels,
  showDetailsPanel,
  traceOnly,
  workspaceView,
} from '~/composables/navigation'
import { layoutMode } from '~/composables/params'
import { initializeTraceView, visibleTraceView } from '~/composables/trace-view'

// the router's first navigation replaces the URL with its initial value,
// so restore the trace selection only after it, when this page is set up
initializeTraceView()
initializeNavigation()
const reportOnly = computed(() => workspaceView.value !== 'file' && !traceOnly.value)
const showDetails = computed(() =>
  workspaceView.value === 'file' ? detailsPanelVisible.value : !traceOnly.value,
)

const onBrowserPanelResizing = useDebounceFn(({ panes }: { panes: { size: number }[] }) => {
  // don't trigger events in the iframe while resizing
  preventBrowserEvents()
  recordDetailsResize(panes)
}, 0)

const onMainResized = useDebounceFn(({ panes }: { panes: { size: number }[] }) => {
  panes.forEach((e, i) => {
    mainSizes.value[i] = e.size
  })
  recordMainResize(panes)
  allowBrowserEvents()
}, 0)

const onModuleResized = useDebounceFn(({ panes }: { panes: { size: number }[] }) => {
  if (!disablePanelDetailsResizing.value) {
    panes.forEach((e, i) => {
      detailSizes.value[i] = e.size
    })
  }
  recordDetailsResize(panes)
  allowBrowserEvents()
}, 0)

const resizingMain = useDebounceFn(({ panes }: { panes: { size: number }[] }) => {
  recordMainResize(panes)
  preventBrowserEvents()
}, 0)

function recordMainResize(panes: { size: number }[]) {
  panels.navigation = panes[0].size
  if (panes[1]) {
    panels.details.size = panes[1].size
  }
}

function recordDetailsResize(panes: { size: number }[]) {
  if (disablePanelDetailsResizing.value) {
    return
  }
  panels.details.browser = panes[0].size
  if (panes[1]) {
    panels.details.main = panes[1].size
  }
}

function preventBrowserEvents() {
  const tester = document.querySelector<HTMLDivElement>('#tester-ui')
  if (tester) {
    tester.style.pointerEvents = 'none'
  }
}

function allowBrowserEvents() {
  const tester = document.querySelector<HTMLDivElement>('#tester-ui')
  if (tester) {
    tester.style.pointerEvents = ''
  }
}

async function toggleDetailsPanel() {
  if (detailsPanelVisible.value) {
    await hideDetailsPanel()
  } else {
    await showDetailsPanel()
  }
}
</script>

<template>
  <div v-if="layoutMode === 'trace'" class="h-screen w-screen overflow-hidden">
    <TraceViewPane v-if="visibleTraceView" />
    <div v-else class="h-full flex items-center justify-center text-sm op-50">No trace found</div>
  </div>
  <div v-else class="h-screen w-screen flex overflow-hidden">
    <NavigationRail />
    <Splitpanes
      class="workspace min-w-0"
      :class="{ 'single-pane': compactLayout || !explorerVisible }"
      @resized="onMainResized"
      @resize="resizingMain"
    >
      <Pane id="test-tree" v-show="explorerVisible" :size="mainSizes[0]">
        <Navigation />
      </Pane>
      <Pane v-show="!compactLayout || !explorerVisible" :size="mainSizes[1]">
        <transition v-if="!browserState && !visibleTraceView" key="ui-detail">
          <Dashboard v-if="workspaceView === 'dashboard'" key="summary" />
          <Coverage v-else-if="workspaceView === 'coverage'" key="coverage" />
          <FileDetails v-else key="details" />
        </transition>
        <template v-else>
          <div class="flex flex-col h-full">
            <Splitpanes
              id="details-splitpanes"
              key="browser-detail"
              :horizontal="detailsPosition === 'bottom'"
              class="flex-1 min-h-0 overflow-hidden"
              :class="{ 'single-pane': reportOnly || !showDetails }"
              @resize="onBrowserPanelResizing"
              @resized="onModuleResized"
            >
              <!-- Keep the tester mounted across report navigation so its document survives. -->
              <Pane v-show="!reportOnly" :size="panels.details.browser" min-size="10">
                <TraceViewPane @toggle-details-panel="toggleDetailsPanel()" />
              </Pane>
              <Pane v-show="showDetails" :size="panels.details.main" min-size="10">
                <div class="h-full overflow-hidden">
                  <Dashboard v-if="workspaceView === 'dashboard'" key="summary" />
                  <Coverage v-else-if="workspaceView === 'coverage'" key="coverage" />
                  <FileDetails
                    v-else-if="showDetails"
                    key="details"
                    @toggle-details-panel="toggleDetailsPanel()"
                  />
                </div>
              </Pane>
            </Splitpanes>
            <ClosedDetailsHeader
              v-if="
                workspaceView === 'file' && detailsPosition === 'bottom' && !detailsPanelVisible
              "
              @toggle-details-panel="toggleDetailsPanel()"
            />
          </div>
        </template>
      </Pane>
    </Splitpanes>
    <ProgressBar class="absolute inset-x-0 top-0 h-2px pointer-events-none" />
  </div>
  <ConnectionOverlay />
</template>

<style scoped>
.single-pane > :deep(.splitpanes__splitter) {
  display: none;
}

.single-pane > .splitpanes__pane {
  flex: 1;
}
</style>
