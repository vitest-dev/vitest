import type { WebSocketStatus } from '@vueuse/core'
import type {
  RunnerTask,
  RunnerTaskEventPack,
  RunnerTaskResultPack,
  RunnerTestFile,
  SerializedRootConfig,
  TestAnnotation,
} from 'vitest'
import type { BrowserRunnerState } from '../../../types'
import type { VitestClient } from './ws'
import { computed, ref, shallowRef, watch } from 'vue'
import { explorerTree } from '~/composables/explorer'
import { isFileNode } from '~/composables/explorer/utils'
import { isSuite as isTaskSuite } from '~/utils/task'
import { createFileTask, getTasks } from '../../../../vitest/src/utils/tasks'
import { ui } from '../../composables/api'
import { ENTRY_URL, isReport } from '../../constants'
import { parseError } from '../error'
import { activeFileId, selectedTest } from '../params'
import { runSeeds, testRunState, unhandledErrors } from './state'
import { createStaticClient } from './static'
import { createWsClient } from './ws'

export { isReport } from '../../constants'

function createVitestClient(): VitestClient {
  let client: VitestClient
  if (isReport) {
    client = createStaticClient()
  } else {
    client = createWsClient(ENTRY_URL, {
      handlers: {
        onTestAnnotate(testId: string, annotation: TestAnnotation) {
          explorerTree.recordTestArtifact(testId, {
            type: 'internal:annotation',
            annotation,
            location: annotation.location,
          })
        },
        onTestArtifactRecord(testId, artifact) {
          explorerTree.recordTestArtifact(testId, artifact)
        },
        onSpecsCollected(specs, startTime) {
          // Run-start specifications identify files before their task trees are collected.
          specs?.forEach((spec) => {
            client.state.clearFiles(spec)
          })
          explorerTree.startTime = startTime || performance.now()
        },
        onCollected(files) {
          // Collection supplies complete task trees that supersede any file placeholders.
          client.state.collectFiles(files)
          if (files) {
            explorerTree.pruneStaleTasks(files)
          }
        },
        onTaskUpdate(packs: RunnerTaskResultPack[], events: RunnerTaskEventPack[]) {
          client.state.updateTasks(packs)
          explorerTree.resumeRun(packs, events)
          testRunState.value = 'running'
        },
        onTestRemoved(path?: string) {
          if (path) {
            client.state.removeFile(path)
            explorerTree.removeFile(path)
          }
        },
        onUserConsoleLog(log) {
          client.state.updateUserLog(log)
        },
        onFinished(_files, errors, _coverage, executionTime) {
          explorerTree.endRun(executionTime)
          unhandledErrors.value = (errors || []).map(parseError)
          client.rpc.getRunSeeds().then((seeds) => {
            runSeeds.value = seeds
          })
        },
        onFinishedReportCoverage() {
          // reload coverage iframe
          const iframe = document.querySelector('iframe#vitest-ui-coverage')
          if (iframe instanceof HTMLIFrameElement && iframe.contentWindow) {
            iframe.contentWindow.location.reload()
          }
        },
      },
    })
  }
  return client
}

export const client: VitestClient = createVitestClient()

export const config = shallowRef<Partial<SerializedRootConfig>>({} as any)
const status = ref<WebSocketStatus>('CONNECTING')
export const availableProjects = computed(
  () => config.value.projects?.map((project) => project.name || '') || [],
)

export const current = computed(() => {
  const currentFileId = activeFileId.value
  return currentFileId ? findById(currentFileId) : undefined
})
export const selectedTask = computed(() => {
  const task = selectedTest.value && client.state.idMap.get(selectedTest.value)
  return task && task.file.id === activeFileId.value ? task : current.value
})
export const currentLogs = computed(
  () =>
    getTasks(current.value)
      .map((i) => i?.logs || [])
      .flat() || [],
)

export function findById(id: string) {
  const file = client.state.idMap.get(id)
  return file as RunnerTestFile | undefined
}

export const isConnected = computed(() => status.value === 'OPEN')
export const isConnecting = computed(() => status.value === 'CONNECTING')

export function runAll() {
  return runFiles(client.state.getFiles())
}

function clearTaskResult(task: RunnerTask) {
  delete task.result
  const node = explorerTree.nodes.get(task.id)
  if (node) {
    node.state = undefined
    // update task mode to allow change icon on skipped tests
    task.mode = 'run'
    node.duration = undefined
    if (isTaskSuite(task)) {
      for (const t of task.tasks) {
        clearTaskResult(t)
      }
    }
  }
}

function clearResults(useFiles: RunnerTestFile[]) {
  const map = explorerTree.nodes
  useFiles.forEach((f) => {
    delete f.result
    getTasks(f).forEach((i) => {
      delete i.result
      if (map.has(i.id)) {
        const task = map.get(i.id)
        if (task) {
          task.state = undefined
          task.mode = 'run'
          task.duration = undefined
        }
      }
    })
    const file = map.get(f.id)
    if (file) {
      file.state = undefined
      file.mode = 'run'
      file.duration = undefined
      if (isFileNode(file)) {
        file.collectDuration = undefined
      }
    }
  })
}

export function runFiles(useFiles: RunnerTestFile[]) {
  clearResults(useFiles)

  explorerTree.startRun()

  return client.rpc.rerun(
    useFiles.map((i) => i.filepath),
    true,
  )
}

export function runTask(task: RunnerTask) {
  clearTaskResult(task)

  explorerTree.startRun()

  return client.rpc.rerunTask(task.id)
}

// @ts-expect-error not typed global
export const browserState = window.__vitest_browser_runner__ as BrowserRunnerState | undefined

// @ts-expect-error not typed global
window.__vitest_ui_api__ = ui

watch(
  () => client.ws,
  (ws) => {
    status.value = isReport ? 'OPEN' : 'CONNECTING'

    ws.addEventListener('open', async () => {
      status.value = 'OPEN'
      client.state.filesMap.clear()
      let [files, _config, errors, seeds] = await Promise.all([
        client.rpc.getFiles(),
        client.rpc.getConfig(),
        client.rpc.getUnhandledErrors(),
        client.rpc.getRunSeeds(),
      ])
      runSeeds.value = seeds
      config.value = _config
      if (_config.standalone) {
        const filenames = await client.rpc.getTestFiles()
        files = filenames.map(([{ name, root }, filepath]) => {
          const file = createFileTask(filepath, root, name)
          file.mode = 'skip'
          return file
        })
      }
      explorerTree.loadFiles(files)
      client.state.collectFiles(files)
      explorerTree.startRun()
      unhandledErrors.value = (errors || []).map(parseError)
    })

    ws.addEventListener('close', () => {
      setTimeout(() => {
        if (status.value === 'CONNECTING') {
          status.value = 'CLOSED'
        }
      }, 1000)
    })
  },
  { immediate: true },
)

// display the first file on init
// if (!activeFileId.value) {
//   const stop = watch(
//     () => client.state.getFiles(),
//     (files) => {
//       if (activeFileId.value) {
//         stop()
//         return
//       }
//
//       if (files.length && files[0].id) {
//         activeFileId.value = files[0].id
//         stop()
//       }
//     },
//     { immediate: true },
//   )
// }
