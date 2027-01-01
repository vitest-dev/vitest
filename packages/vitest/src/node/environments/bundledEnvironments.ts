import type {
  DevEnvironment,
  Environment,
  NormalizedHotChannelClient,
  ResolvedConfig as ResolvedViteConfig,
  Rollup,
  ViteDevServer,
} from 'vite'
import type { ResolvedConfig } from '../types/config'
import { readFile } from 'node:fs/promises'
import { cleanUrl } from '@vitest/utils/helpers'
import { basename, dirname, normalize, relative, resolve } from 'pathe'
import { version as viteVersion } from 'vite'
import { detectCodeBlock } from '../../utils/test-helpers'
import { parseFilter } from '../cli/filter'
import { filterTestFiles, globProjectTestFiles } from '../projects/globProjectFiles'

// custom environments are only loaded in the worker, so their Vite environment is not known here
const viteEnvironments: Record<string, string> = {
  node: 'ssr',
  'edge-runtime': 'ssr',
  jsdom: 'client',
  'happy-dom': 'client',
}

/**
 * Bundled environments are built from a list of entry points ahead of time,
 * so every test file and setup file has to be known before the server starts.
 */
export async function setupBundledEnvironmentsInput(
  viteConfig: ResolvedViteConfig,
  configs: ResolvedConfig[],
  cliFilters: string[],
  browserEntries: string[] = [],
): Promise<void> {
  const inputs = new Map<string, Set<string>>()
  for (const name in viteConfig.environments) {
    if (viteConfig.environments[name].isBundled) {
      inputs.set(name, new Set())
    }
  }
  if (!inputs.size) {
    return
  }

  const filters = cliFilters.map((filter) => parseFilter(filter).filename)
  await Promise.all(
    configs.map(async (config) => {
      const dir = config.dir || config.root
      const testFiles = filterTestFiles(
        await globProjectTestFiles(config.include, config.exclude, config.includeSource, dir),
        filters,
        dir,
      )
      const configEntries = getConfigEntries(config)
      await Promise.all(
        testFiles.map(async (file) => {
          let name: string | undefined = 'client'
          if (!config.browser.enabled) {
            const { env = config.environment } = detectCodeBlock(await readFile(file, 'utf-8'))
            name = viteEnvironments[env]
          }
          for (const [inputName, input] of inputs) {
            if (name == null || name === inputName) {
              input.add(file)
              configEntries.forEach((entry) => input.add(entry))
            }
          }
        }),
      )
    }),
  )

  const clientInput = inputs.get('client')
  if (clientInput?.size) {
    browserEntries.forEach((entry) => clientInput.add(entry))
  }

  for (const [name, input] of inputs) {
    const rolldownOptions = viteConfig.environments[name].build.rolldownOptions
    rolldownOptions.input = mergeInput(rolldownOptions.input, input)
    // entries like the diff config are imported for their exports,
    // client builds drop them by default
    rolldownOptions.preserveEntrySignatures ??= 'allow-extension'
  }
}

// modules that the worker imports besides the test files
function getConfigEntries(config: ResolvedConfig): string[] {
  const entries = [...config.setupFiles, ...config.snapshotSerializers]
  if (typeof config.diff === 'string') {
    entries.push(config.diff)
  }
  if (config.runner) {
    entries.push(config.runner)
  }
  if (config.snapshotEnvironment) {
    entries.push(config.snapshotEnvironment)
  }
  const { coverage } = config
  if (coverage.enabled && coverage.provider === 'custom' && coverage.customProviderModule) {
    entries.push(coverage.customProviderModule)
  }
  return entries
}

type RolldownInput = ResolvedViteConfig['build']['rolldownOptions']['input']

function getInputFiles(input: RolldownInput): string[] {
  if (input == null) {
    return []
  }
  if (typeof input === 'string' || Array.isArray(input)) {
    return [input].flat()
  }
  return Object.values(input)
}

/**
 * Bundled environments can't import files that weren't known when the bundle was built.
 */
export function isMissingBundledEntry(server: ViteDevServer, file: string): boolean {
  const inputs = Object.values(server.config.environments)
    .filter((environment) => environment.isBundled)
    .map((environment) => getInputFiles(environment.build.rolldownOptions.input))
  return inputs.length > 0 && !inputs.some((input) => input.includes(file))
}

const brokenFiles = new WeakMap<DevEnvironment, Set<string | undefined>>()

/**
 * Rolldown updates the output lazily after a file changes,
 * so the bundle is regenerated before the tests import it.
 */
export async function waitForLatestBundle(environment: DevEnvironment): Promise<void> {
  const bundledDev = environment.bundledDev
  if (!bundledDev) {
    return
  }
  try {
    if (bundledDev.hasBuildOutput && (await bundledDev.prepareOutputForPageLoad())) {
      // a failed update started a full build
      await getInternals(bundledDev)._devEngine?.ensureLatestBuildOutput()
    }
    await waitForBuildOutput(bundledDev)
    brokenFiles.delete(environment)
  } catch (error) {
    const { lastBuildError } = getInternals(bundledDev)
    brokenFiles.set(
      environment,
      new Set(lastBuildError?.errors?.map(({ id }) => id && cleanUrl(normalize(id)))),
    )
    throw error
  }
}

/**
 * A failed build stops every test, so all of them have to run again when the file is fixed.
 */
export function isBrokenBundledFile(environment: DevEnvironment, file: string): boolean {
  return !!brokenFiles.get(environment)?.has(file)
}

type BundledDev = NonNullable<DevEnvironment['bundledDev']>

// these members are not part of Vite's public types
interface BundledDevInternals {
  _closed: boolean
  _devEngine?: { ensureLatestBuildOutput: () => Promise<void> }
  _waitForInitialBuildSuccess: () => Promise<void>
  lastBuildError: { errors?: { id?: string }[] } | null
}

function getInternals(bundledDev: BundledDev): BundledDevInternals {
  return bundledDev as unknown as BundledDevInternals
}

async function waitForBuildOutput(bundledDev: BundledDev): Promise<void> {
  const internals = getInternals(bundledDev)
  await internals._waitForInitialBuildSuccess()
  // the build can finish before Vite stores its output
  while (internals._devEngine && !internals._closed && !bundledDev.hasBuildOutput) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    await internals._waitForInitialBuildSuccess()
  }
}

/**
 * Bundled environments only serve chunks, so single modules are transformed by Vitest's own environment.
 */
export function getTransformEnvironment(
  server: ViteDevServer,
  environment: DevEnvironment,
): DevEnvironment {
  return environment.bundledDev ? server.environments.__vitest__ : environment
}

interface BundledChunkVersion {
  key: string
  generation: number | undefined
}

/**
 * Identifies the chunk by its content, because a new build doesn't change every chunk.
 */
export async function getBundledChunkVersion(
  environment: DevEnvironment,
  url: string,
  importer: string | undefined,
): Promise<BundledChunkVersion | undefined> {
  const { bundledDev, config } = environment
  if (!bundledDev) {
    return
  }
  const { facadeToChunk, memoryFiles } = bundledDev
  let name: string | undefined = url
  if (!importer) {
    const facade = facadeToChunk.has(url) ? url : await bundledDev.resolveEntryFacade(url)
    name = facade && facadeToChunk.get(facade)
  } else if (url[0] === '.') {
    name = relative(resolve(config.root, config.build.outDir), resolve(dirname(importer), url))
  }
  const file = name && memoryFiles.get(name)
  if (!file || !file.etag) {
    return
  }
  const map = file.sourcemapPath ? memoryFiles.get(file.sourcemapPath) : undefined
  return {
    // Vite returns additional information about the chunk when it is requested as an entry
    key: JSON.stringify([importer ? null : url, name, file.etag, map?.etag]),
    generation: bundledDev.outputGeneration,
  }
}

export interface BundledScript {
  code: string
  map: Rollup.SourceMap
}

export const PAYLOAD_FILE = '__rolldown_hmr_patch.js'

// the code of the chunks that workers run, it is different from the code in the bundle
const executedChunks = new WeakMap<DevEnvironment, Map<string, BundledScript>>()

export function setExecutedChunk(
  environment: DevEnvironment,
  id: string,
  script: BundledScript,
): void {
  let chunks = executedChunks.get(environment)
  if (!chunks) {
    chunks = new Map()
    executedChunks.set(environment, chunks)
  }
  chunks.set(id, script)
}

const servedPayloads = new WeakMap<DevEnvironment, Map<string, BundledScript>>()
const chunkSourceMaps = new WeakMap<object, Rollup.SourceMap>()

/**
 * Returns the code that V8 executed. Browsers load chunks by their url, workers load them by their id.
 */
export function getBundledScript(
  environment: DevEnvironment,
  id: string,
): BundledScript | undefined {
  const executed = executedChunks.get(environment)?.get(id)
  if (executed) {
    return executed
  }
  const { base, root, build } = environment.config
  const outDir = resolve(root, build.outDir)
  const payloadQuery = getPayloadQuery(environment, id)
  if (payloadQuery != null) {
    return servedPayloads.get(environment)?.get(payloadQuery)
  }
  const url = cleanUrl(id)
  const chunk = url.startsWith(base) ? url.slice(base.length) : url
  const memoryFiles = environment.bundledDev?.memoryFiles
  const code = memoryFiles?.get(chunk)?.source
  const mapFile = memoryFiles?.get(`${chunk}.map`)
  if (code == null || !mapFile) {
    return
  }
  let map = chunkSourceMaps.get(mapFile)
  if (!map) {
    map = resolveSourceMapSources(
      JSON.parse(decodeSource(mapFile.source)) as Rollup.SourceMap,
      dirname(resolve(outDir, chunk)),
    )
    chunkSourceMaps.set(mapFile, map)
  }
  return { code: decodeSource(code), map }
}

/**
 * Stack traces only need the source map, Vite keeps it for the payloads that it served.
 */
export function getBundledSourceMap(
  environment: DevEnvironment,
  id: string,
): Rollup.SourceMap | undefined {
  const query = getPayloadQuery(environment, id)
  if (query == null) {
    return getBundledScript(environment, id)?.map
  }
  const map = environment.bundledDev?.getPayloadMap(query)
  return map ? parsePayloadMap(environment, map) : undefined
}

/**
 * Modules that are imported dynamically are not part of the bundle,
 * Vite renders them for every request.
 */
export function isPayloadUrl(url: string): boolean {
  return url.startsWith(`/${PAYLOAD_FILE}?`)
}

function getPayloadQuery(environment: DevEnvironment, url: string): string | undefined {
  const prefix = `${environment.config.base}${PAYLOAD_FILE}?`
  return url.startsWith(prefix) ? url.slice(prefix.length) : undefined
}

function parsePayloadMap(environment: DevEnvironment, map: string): Rollup.SourceMap {
  const { root, build } = environment.config
  return resolveSourceMapSources(JSON.parse(map), resolve(root, build.outDir))
}

// Vite doesn't keep the code of the payloads, but V8 coverage needs it
function captureServedPayloads(server: ViteDevServer, environment: DevEnvironment): void {
  const bundledDev = environment.bundledDev!
  const payloads = new Map<string, BundledScript>()
  servedPayloads.set(environment, payloads)
  const renderPatch = bundledDev.renderPatch.bind(bundledDev)
  bundledDev.renderPatch = async (query) => {
    const result = await renderPatch(query)
    const { code, map } = result.payload
    if (map && server.config.test?.coverage.enabled) {
      payloads.set(query, { code, map: parsePayloadMap(environment, map) })
    }
    return result
  }
}

function decodeSource(source: string | Uint8Array): string {
  return typeof source === 'string' ? source : new TextDecoder().decode(source)
}

export function resolveSourceMapSources<T extends { sources: (string | null)[] }>(
  map: T,
  directory: string,
): T {
  return {
    ...map,
    sources: map.sources.map((source) =>
      source == null || source[0] === '\0' ? source : resolve(directory, source),
    ),
  }
}

const bundledImporters = new WeakMap<Environment, Map<string, Set<string>>>()

export function setBundledImporters(
  environment: Environment,
  importers: Map<string, Set<string>>,
): void {
  bundledImporters.set(environment, importers)
}

/**
 * Bundled environments don't populate the module graph, so the watcher
 * reads the importers recorded when the bundle was rendered.
 */
export function getBundledImporters(
  environment: DevEnvironment,
  file: string,
): Set<string> | undefined {
  return bundledImporters.get(environment)?.get(file)
}

function mergeInput(
  userInput: RolldownInput,
  entries: Set<string>,
): string[] | Record<string, string> {
  if (userInput == null || typeof userInput === 'string' || Array.isArray(userInput)) {
    return Array.from(new Set([...(userInput == null ? [] : [userInput].flat()), ...entries]))
  }
  // named entries use the name as the output file name
  const input = { ...userInput }
  const files = new Set(Object.values(input))
  for (const entry of entries) {
    if (files.has(entry)) {
      continue
    }
    const name = basename(entry).replace(/\.[^.]+$/, '')
    let uniqueName = name
    for (let index = 1; uniqueName in input; index++) {
      uniqueName = `${name}~${index}`
    }
    input[uniqueName] = entry
  }
  return input
}

function getBundledEnvironments(server: ViteDevServer): DevEnvironment[] {
  return Object.values(server.environments).filter((environment) => environment.bundledDev)
}

export function setupBundledEnvironments(server: ViteDevServer): void {
  for (const environment of getBundledEnvironments(server)) {
    if (!environment.bundledDev!.renderPatch) {
      throw new Error(
        `Full bundle mode requires Vite 8.4.4 or newer, but the current version is ${viteVersion}.`,
      )
    }
    captureServedPayloads(server, environment)
    mutePageUpdates(environment)
  }
}

// Vitest reruns tests itself, an update from Vite would reload the page while the tests are running
function mutePageUpdates(environment: DevEnvironment): void {
  const on = environment.hot.on.bind(environment.hot)
  environment.hot.on = (
    event: string,
    listener: (payload: any, client: NormalizedHotChannelClient) => unknown,
  ) => {
    on(event, (payload: any, client: NormalizedHotChannelClient) =>
      listener(payload, client && getMutedClient(client)),
    )
  }
  const send = environment.hot.send.bind(environment.hot)
  environment.hot.send = (...args: any[]) => {
    if (!isPageUpdate(args[0])) {
      send(...(args as Parameters<typeof send>))
    }
  }
}

const mutedClients = new WeakMap<NormalizedHotChannelClient, NormalizedHotChannelClient>()

function getMutedClient(client: NormalizedHotChannelClient): NormalizedHotChannelClient {
  let muted = mutedClients.get(client)
  if (!muted) {
    muted = {
      send: (...args: any[]) => {
        if (!isPageUpdate(args[0])) {
          client.send(...(args as Parameters<typeof client.send>))
        }
      },
    }
    mutedClients.set(client, muted)
  }
  return muted
}

function isPageUpdate(payload: unknown): boolean {
  return (
    typeof payload === 'object' &&
    payload != null &&
    'type' in payload &&
    (payload.type === 'full-reload' || payload.type === 'bundled-dev-update')
  )
}
