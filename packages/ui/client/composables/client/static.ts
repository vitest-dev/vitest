import type { RunnerTestFile, SerializedRootConfig } from 'vitest'
import type {
  SharedModuleGraphByProject,
  TestFailureReport,
} from '../../../../vitest/src/types/general'
import type { VitestClient, VitestClientRpc } from './ws'
import { parseStructured } from '@vitest/utils/serialize'
import { decompressSync, strFromU8 } from 'fflate'
import { reactive } from 'vue'
import { StateManager } from './state'

export interface HTMLReportMetadata {
  files: RunnerTestFile[]
  config: SerializedRootConfig
  moduleGraph: SharedModuleGraphByProject
  unhandledErrors: unknown[]
  testModules: {
    projectName: string
    moduleId: string
    relativeModuleId: string
  }[]
  sourceCode: {
    codeTable: string[]
    testModules: { [projectName: string]: { [relativeModuleId: string]: number } }
  }
  // the reports of tests with failed attempts
  failureReports: Record<string, TestFailureReport>
  runSeeds: string[]
}

function deserializeReportMetadata(metadata: HTMLReportMetadata) {
  const sourceCodes: { [moduleId: string]: string } = {}
  for (const testModule of metadata.testModules) {
    const codeIndex =
      metadata.sourceCode.testModules[testModule.projectName]?.[testModule.relativeModuleId]
    if (codeIndex != null) {
      sourceCodes[testModule.moduleId] = metadata.sourceCode.codeTable[codeIndex]
    }
  }

  const rpc: VitestClientRpc = {
    getFiles: async () => {
      return metadata.files
    },
    getConfig: async () => {
      return metadata.config
    },
    getModuleGraph: async (projectName, id, viteEnvironment) => {
      // the reporter keys graphs by the environment the file ran in, which is the file's
      // `viteEnvironment`. It's unset only for files that never ran, which have no graph.
      const graph = viteEnvironment
        ? metadata.moduleGraph[projectName]?.[viteEnvironment]
        : undefined
      return { modules: graph?.modules ?? {}, roots: graph?.rootsByTestFile[id] ?? [] }
    },
    getUnhandledErrors: async () => {
      return metadata.unhandledErrors
    },
    getRunSeeds: async () => {
      return metadata.runSeeds ?? []
    },
    getFailureReports: async (testIds) => {
      return Object.fromEntries(
        testIds.flatMap((id) => {
          const report = metadata.failureReports?.[id]
          return report ? [[id, report]] : []
        }),
      )
    },
    readTestFile: async (id) => {
      return sourceCodes[id]
    },
    getPaths: async () => [],
    getResolvedProjectLabels: async () => [],
    getExternalResult: async () => undefined,
    getTransformResult: async () => undefined,
    rerun: async () => {},
    rerunTask: async () => {},
    updateSnapshot: async () => {},
    saveTestFile: async () => {},
    getTestFiles: async () => [],
  }
  return rpc
}

export function createStaticClient(): VitestClient {
  const ctx = reactive<VitestClient>({
    ws: new EventTarget() as WebSocket,
    state: new StateManager(),
    rpc: undefined!,
    reconnect: async () => {},
  }) as VitestClient

  async function registerMetadata() {
    const content = await window.HTML_REPORT_METADATA!
    let metadata: HTMLReportMetadata
    // Check for gzip magic numbers (0x1f 0x8b) to determine if content is compressed.
    // This handles cases where a static server incorrectly sets Content-Encoding: gzip
    // for .gz files, causing the browser to auto-decompress before we process the raw gzip data.
    if (content.length >= 2 && content[0] === 0x1f && content[1] === 0x8b) {
      const decompressed = strFromU8(decompressSync(content))
      metadata = parseStructured(decompressed)
    } else {
      metadata = parseStructured(strFromU8(content))
    }
    ctx.rpc = deserializeReportMetadata(metadata)
    ctx.ws.dispatchEvent(new Event('open'))
  }

  registerMetadata()

  return ctx
}
