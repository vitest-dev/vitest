import type { RunnerTestFile as File, RunnerTask as Task } from 'vitest'
import type { Params } from './params'
import { useLocalStorage, useMediaQuery, watchOnce } from '@vueuse/core'
import { computed, nextTick, reactive, ref, shallowRef, watch } from 'vue'
import { iframeRunning, viewport } from './browser'
import { browserState, client, config, findById } from './client'
import { testRunState } from './client/state'
import { showTaskSource } from './codemirror'
import { activeFileId, columnNumber, lineNumber, selectedTest, viewMode } from './params'

export const currentModule = ref<File>()
export const compactLayout = useMediaQuery('(max-width: 700px)')
const explorerOpen = ref(!compactLayout.value)
watch(compactLayout, (compact) => (explorerOpen.value = !compact))
// The compact tree covers the tester, which must receive input during a run.
export const explorerVisible = computed({
  get: () => explorerOpen.value && !(compactLayout.value && iframeRunning.value),
  set: (visible: boolean) => {
    explorerOpen.value = visible
  },
})

type WorkspaceView = 'dashboard' | 'coverage' | 'trace' | 'file'
export const workspaceView = ref<WorkspaceView>('dashboard')
// Temporarily cover a report during execution without losing the selected report.
export const traceOnly = computed(
  () => workspaceView.value === 'trace' || (iframeRunning.value && workspaceView.value !== 'file'),
)
export const disableCoverage = ref(true)
const coverage = computed(() => config.value?.coverage)
export const coverageConfigured = computed(() => coverage.value?.enabled)
export const coverageEnabled = computed(() => {
  return coverageConfigured.value && !!coverage.value?.htmlDir
})
export const mainSizes = useLocalStorage<[left: number, right: number]>(
  'vitest-ui_splitpanes-mainSizes',
  [33, 67],
)
const defaultPreviewSize = 45
export const detailSizes = useLocalStorage<[left: number, right: number]>(
  'vitest-ui_splitpanes-detailSizes',
  // @ts-expect-error "browserState" is not initialised yet
  window.__vitest_browser_runner__?.provider === 'webdriverio'
    ? [(viewport.value[0] / window.outerWidth) * 100, 67]
    : [defaultPreviewSize, 100 - defaultPreviewSize],
)
export const traceViewSplitSizes = useLocalStorage<[steps: number, iframe: number]>(
  'vitest-ui_splitpanes-traceViewSplitSizes',
  [30, 70],
)

export const detailsPanelVisible = useLocalStorage<boolean>('vitest-ui_details-panel-visible', true)

export const detailsPosition = ref<'right' | 'bottom'>('right')

nextTick(() => {
  watch(config, () => {
    if (config.value?.browser?.detailsPanelPosition) {
      detailsPosition.value = config.value.browser.detailsPanelPosition
    }
  })
})

// live sizes of panels in percentage
export const panels = reactive({
  navigation: mainSizes.value[0],
  details: {
    size: mainSizes.value[1],
    // these sizes are relative to the details panel
    browser: detailSizes.value[0],
    main: detailSizes.value[1],
  },
})

export const disablePanelDetailsResizing = shallowRef(false)

let panelResizeToken = 0

export async function hideDetailsPanel() {
  const token = ++panelResizeToken
  disablePanelDetailsResizing.value = true
  try {
    await nextTick()
    // detailSizes has [<browser panel size>,<main panel size>]
    detailSizes.value = [100, detailSizes.value[1]]
    panels.details.browser = 100
    panels.details.main = 0
    detailsPanelVisible.value = false
    // avoid race with useDebounceFn at index.vue
    await new Promise((resolve) => setTimeout(resolve, 10))
  } finally {
    if (token === panelResizeToken) {
      disablePanelDetailsResizing.value = false
    }
  }
}

export async function showDetailsPanel() {
  const token = ++panelResizeToken
  disablePanelDetailsResizing.value = true
  try {
    await nextTick()
    // detailSizes has [100,<main panel size>]
    const mainSize = detailSizes.value[1] || 100 - defaultPreviewSize
    panels.details.main = mainSize
    panels.details.browser = 100 - mainSize
    detailSizes.value = [panels.details.browser, panels.details.main]
    detailsPanelVisible.value = true
    // avoid race with useDebounceFn at index.vue
    await new Promise((resolve) => setTimeout(resolve, 10))
  } finally {
    if (token === panelResizeToken) {
      disablePanelDetailsResizing.value = false
    }
  }
}

watch(
  testRunState,
  (state) => {
    disableCoverage.value = state === 'running'
  },
  { immediate: true },
)

export function initializeNavigation() {
  if (browserState) {
    workspaceView.value = 'trace'
  }
  const file = activeFileId.value
  if (file && file.length > 0) {
    const current = findById(file)
    if (current) {
      currentModule.value = current
      workspaceView.value = 'file'
    } else {
      watchOnce(
        () => client.state.getFiles(),
        () => {
          currentModule.value = findById(file)
          workspaceView.value = 'file'
        },
      )
    }
  }
}

export function showWorkspace(view: WorkspaceView) {
  if (compactLayout.value) {
    explorerVisible.value = false
  }
  workspaceView.value = view
  if (view !== 'file') {
    currentModule.value = undefined
    activeFileId.value = ''
  }
  if (view === 'trace') {
    selectedTest.value = null
  }
}

export function navigateTo({
  file,
  line,
  view,
  test,
  column,
}: Omit<Params, 'layout' | 'traceAttempt' | 'traceStep'>) {
  activeFileId.value = file
  lineNumber.value = line
  columnNumber.value = column
  viewMode.value = view
  selectedTest.value = test
  currentModule.value = findById(file)
  showWorkspace('file')
}

export function clickOnTask(task: Task) {
  const isFile = 'filepath' in task
  if (!isFile && viewMode.value === 'editor') {
    showTaskSource(task)
  } else {
    navigateTo({
      file: task.file.id,
      test: isFile ? null : task.id,
      line: null,
      view: viewMode.value,
      column: null,
    })
  }
}

function calculateBrowserPanel() {
  // we don't scale webdriverio provider because it doesn't support scaling
  // TODO: find a way to make this universal - maybe show browser separately(?)
  if (browserState?.provider === 'webdriverio') {
    const parentWindow = window.outerWidth * (panels.details.size / 100)
    // 40 is 20px padding for each side
    const tabWidth = ((viewport.value[0] + 20) / parentWindow) * 100
    return tabWidth
  }
  return defaultPreviewSize
}

export function showNavigationPanel() {
  explorerVisible.value = true
  panels.navigation = 33
  panels.details.size = 67
  mainSizes.value = [33, 67]
}

export function updateBrowserPanel() {
  // we don't need to change the size of the browser panel if the right
  // panel is hidden
  if (panels.details.main === 0) {
    return
  }

  panels.details.browser = calculateBrowserPanel()
  panels.details.main = 100 - panels.details.browser

  detailSizes.value = [panels.details.browser, panels.details.main]
}

export function toggleDetailsPosition() {
  // just change the layout, the sizes should be preserved
  detailsPosition.value = detailsPosition.value === 'right' ? 'bottom' : 'right'
}
