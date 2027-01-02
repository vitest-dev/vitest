import type { UserConfig as ViteUserConfig } from 'vite'
import type { TestUserConfig } from 'vitest/node'
import type { RunVitestConfig, TestFsStructure, VitestRunnerCLIOptions } from '../../test-utils'
import * as yauzl from 'yauzl'
import { runInlineTests, runVitest } from '../../test-utils'
import { instances, provider } from '../settings'

export { instances, provider } from '../settings'

// Vitest knows that only the playwright provider bypasses the HTTP cache for intercepted mocks
export const customProvider = { ...provider, name: 'custom' }

// every browser instance is a worker, so `runVitest`'s default of a single
// worker would run the instances one after another
function getMaxWorkers(instanceCount: number) {
  return Math.max(instanceCount, 1)
}

export async function runInlineBrowserTests(
  structure: TestFsStructure,
  config?: RunVitestConfig,
  options?: VitestRunnerCLIOptions,
) {
  return runInlineTests(
    structure,
    {
      watch: false,
      reporters: 'none',
      maxWorkers: getMaxWorkers(config?.browser?.instances?.length ?? instances.length),
      ...config,
      browser: {
        enabled: true,
        provider,
        instances,
        headless: true,
        ...config?.browser,
      } as TestUserConfig['browser'],
    },
    options,
  )
}

export async function runBrowserTests(
  config?: Omit<TestUserConfig, 'browser'> & { browser?: Partial<TestUserConfig['browser']> },
  include?: string[],
  viteOverrides?: Partial<ViteUserConfig>,
  runnerOptions?: VitestRunnerCLIOptions,
) {
  const result = await runVitest(
    {
      watch: false,
      reporters: 'none',
      maxWorkers: getMaxWorkers(config?.browser?.instances?.length ?? instances.length),
      ...config,
      browser: { headless: true, ...config?.browser },
      $viteConfig: viteOverrides,
    },
    include,
    runnerOptions,
  )

  return {
    ...result,
    ctx: result.ctx!,
    stderr: result.stderr.replace(
      "Testing types with tsc and vue-tsc is an experimental feature.\nBreaking changes might not follow SemVer, please pin Vitest's version when using it.\n",
      '',
    ),
  }
}

export async function readTraceZip(
  zipPath: string,
): Promise<{ entries: string[]; events: any[]; network: any[] }> {
  const zipFile = new ZipFile(zipPath)
  try {
    const entries = await zipFile.entries()
    const events = parseTraceLines(await zipFile.read('trace.trace'))
    const network = parseTraceLines(await zipFile.read('trace.network'))
    return { entries, events, network }
  } finally {
    zipFile.close()
  }
}

function parseTraceLines(buffer: Buffer): any[] {
  return buffer
    .toString('utf-8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

// https://github.com/microsoft/playwright/blob/cd36dab6ecc7f4b3adeec333e55f9ac03711a9b1/packages/playwright-core/src/server/utils/zipFile.ts#L21
class ZipFile {
  private readonly fileName: string
  private zipFile?: yauzl.ZipFile
  private readonly openedPromise: Promise<void>
  private readonly entriesMap = new Map<string, yauzl.Entry>()

  constructor(fileName: string) {
    this.fileName = fileName
    this.openedPromise = this.open()
  }

  private async open(): Promise<void> {
    this.zipFile = await new Promise<yauzl.ZipFile>((resolve, reject) => {
      yauzl.open(this.fileName, { lazyEntries: true, autoClose: false }, (error, zipFile) => {
        if (error || !zipFile) {
          reject(error || new Error(`Cannot open zip: ${this.fileName}`))
          return
        }
        resolve(zipFile)
      })
    })

    await new Promise<void>((resolve, reject) => {
      this.zipFile!.readEntry()
      this.zipFile!.on('entry', (entry) => {
        this.entriesMap.set(entry.fileName, entry)
        this.zipFile!.readEntry()
      })
      this.zipFile!.on('end', resolve)
      this.zipFile!.on('error', reject)
    })
  }

  async entries(): Promise<string[]> {
    await this.openedPromise
    return [...this.entriesMap.keys()]
  }

  async read(entryPath: string): Promise<Buffer> {
    await this.openedPromise
    const entry = this.entriesMap.get(entryPath)
    if (!entry || !this.zipFile) {
      throw new Error(`${entryPath} not found in file ${this.fileName}`)
    }

    return await new Promise((resolve, reject) => {
      this.zipFile!.openReadStream(entry, (error, stream) => {
        if (error || !stream) {
          reject(error || new Error(`Cannot read ${entryPath} from file ${this.fileName}`))
          return
        }

        const buffers: Buffer[] = []
        stream.on('data', (data) => buffers.push(data))
        stream.on('error', reject)
        stream.on('end', () => resolve(Buffer.concat(buffers)))
      })
    })
  }

  close(): void {
    this.zipFile?.close()
  }
}
