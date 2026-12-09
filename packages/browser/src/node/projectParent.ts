import type { StackTraceParserOptions } from '@vitest/utils/source-map'
import type { HtmlTagDescriptor } from 'vite'
import type { ParsedStack, TestError } from 'vitest'
import type {
  BrowserCommand,
  BrowserScript,
  ResolvedConfig,
  TestProject,
  Vite,
  Vitest,
} from 'vitest/node'
import type { BundledPages } from './bundledPages'
import type { BrowserServerState } from './state'
import { readFile } from 'node:fs/promises'
import { distClientRoot as uiClientRoot } from '@vitest/ui'
import { parseErrorStacktrace, parseStacktrace } from '@vitest/utils/source-map'
import { extractSourcemapFromFile } from '@vitest/utils/source-map/node'
import { dirname, join, resolve } from 'pathe'
import { BrowserServerCDPHandler } from './cdp'
import builtinCommands from './commands/index'
import { distRoot, errorCatcherPath, matchersPath } from './constants'
import { ProjectBrowser } from './project'
import { slash } from './utils'

export class ParentBrowserProject {
  public orchestratorScripts: string | undefined

  public faviconUrl: string
  public prefixOrchestratorUrl: string
  public prefixTesterUrl: string
  public manifest: Promise<Vite.Manifest> | Vite.Manifest

  public vite!: Vite.ViteDevServer
  private stackTraceOptions: StackTraceParserOptions
  public orchestratorHtml: Promise<string> | string
  public injectorJs: Promise<string> | string
  public stateJs: Promise<string> | string
  public errorCatcherUrl: string = join('/@fs/', errorCatcherPath)
  public matchersUrl: string = join('/@fs/', matchersPath)
  public bundledPages: BundledPages | undefined

  public initScripts: string[] = []

  public commands: Record<string, BrowserCommand<any>> = {}
  public children: Set<ProjectBrowser> = new Set()
  public vitest: Vitest

  public config: ResolvedConfig

  // cache for non-vite source maps
  private sourceMapCache = new Map<string, any>()

  constructor(
    ctx: { config: ResolvedConfig; vitest: Vitest },
    public base: string,
  ) {
    this.vitest = ctx.vitest
    this.config = ctx.config
    this.stackTraceOptions = {
      frameFilter: this.config.onStackTrace,
      getSourceMap: (id) => {
        if (this.sourceMapCache.has(id)) {
          return this.sourceMapCache.get(id)
        }

        if (this.vite.environments.client.bundledDev) {
          return this.getBundledSourceMap(id)
        }

        const result = this.vite.moduleGraph.getModuleById(id)?.transformResult
        const filePath = id.split('?')[0]
        // prefer the map stored on disk when the transform pipeline can't
        // provide a usable one:
        // - pre-bundled deps: the pipeline map resolves back into the
        //   optimizer cache, while the map esbuild wrote next to the file
        //   points at the real package sources (since Vite 8.1, the file has
        //   no source map comment and the pipeline map is already correct)
        // - an empty `mappings` means the map was intentionally not served
        //   to the browser (`vitest:browser:framework-sourcemaps`), but disk
        //   is still the source of truth for error stack traces
        if (
          result &&
          (!result.map ||
            result.map.mappings === '' ||
            filePath.startsWith(this.vite.config.cacheDir))
        ) {
          const extracted = extractSourcemapFromFile(result.code, filePath)
          if (extracted || !result.map?.mappings) {
            this.sourceMapCache.set(id, extracted?.map)
            return extracted?.map
          }
        }

        return result?.map
      },
      getUrlId: (id) => {
        const moduleGraph = this.vite.environments.client.moduleGraph
        const mod = moduleGraph.getModuleById(id)
        if (mod) {
          return id
        }
        const resolvedPath = resolve(this.vite.config.root, id.slice(1))
        const modUrl = moduleGraph.getModuleById(resolvedPath)
        if (modUrl) {
          return resolvedPath
        }
        // some browsers (looking at you, safari) don't report queries in stack traces
        // the next best thing is to try the first id that this file resolves to
        const files = moduleGraph.getModulesByFile(resolvedPath)
        if (files && files.size) {
          return files.values().next().value!.id!
        }
        return id
      },
    }

    for (const [name, command] of Object.entries(builtinCommands)) {
      this.commands[name] ??= command
    }

    // validate names because they can't be used as identifiers
    for (const command in this.config.browser.commands) {
      if (!/^[a-z_$][\w$]*$/i.test(command)) {
        throw new Error(
          `Invalid command name "${command}". Only alphanumeric characters, $ and _ are allowed.`,
        )
      }
      this.commands[command] = this.config.browser.commands[command]
    }

    this.prefixTesterUrl = `${base || '/'}`
    this.prefixOrchestratorUrl = `${base}__vitest_test__/`
    this.faviconUrl = `${base}__vitest__/favicon.svg`

    this.manifest = (async () => {
      return JSON.parse(await readFile(`${distRoot}/client/.vite/manifest.json`, 'utf8'))
    })().then((manifest) => (this.manifest = manifest))

    this.orchestratorHtml = (
      this.config.browser.ui
        ? readFile(resolve(uiClientRoot, 'index.html'), 'utf8')
        : readFile(resolve(distRoot, 'client/orchestrator.html'), 'utf8')
    ).then((html) => (this.orchestratorHtml = html))
    this.injectorJs = readFile(resolve(distRoot, 'client/esm-client-injector.js'), 'utf8').then(
      (js) => (this.injectorJs = js),
    )
    this.stateJs = readFile(resolve(distRoot, 'state.js'), 'utf-8').then(
      (js) => (this.stateJs = js),
    )
  }

  public async resolveBundledEntryUrl(id: string): Promise<string | undefined> {
    const bundledDev = this.vite.environments.client.bundledDev
    if (!bundledDev) {
      return
    }
    id = this.bundledPages?.entryAliases.get(id) ?? id
    const facade = bundledDev.facadeToChunk.has(id) ? id : await bundledDev.resolveEntryFacade(id)
    const chunk = facade && bundledDev.facadeToChunk.get(facade)
    return chunk && join(this.vite.config.base, chunk)
  }

  /**
   * Vite builds the bundle when the server starts listening,
   * so entry chunks are known only after the initial build.
   * After a file changes, the output is regenerated on demand.
   */
  public async waitForBundle(): Promise<void> {
    const bundledDev = this.vite.environments.client.bundledDev
    if (!bundledDev) {
      return
    }
    if (bundledDev.hasBuildOutput) {
      await bundledDev.triggerBundleRegenerationIfStale()
    }
    await waitForBuildSuccess(bundledDev)
  }

  private bundledSourceMaps = new WeakMap<object, any>()

  /**
   * Returns the source map of a bundled chunk with absolute sources.
   * The id is either the url of the chunk or a file bundled as an entry point.
   */
  public getBundledSourceMap(id: string): any {
    const bundledDev = this.vite.environments.client.bundledDev
    if (!bundledDev) {
      return
    }
    const base = this.vite.config.base
    const chunk =
      bundledDev.facadeToChunk.get(id) ?? (id.startsWith(base) ? id.slice(base.length) : id)
    const file = bundledDev.memoryFiles.get(`${chunk}.map`)
    if (!file) {
      return
    }
    if (this.bundledSourceMaps.has(file)) {
      return this.bundledSourceMaps.get(file)
    }
    const map = JSON.parse(
      typeof file.source === 'string' ? file.source : new TextDecoder().decode(file.source),
    )
    // sources are relative to the chunk's location in the output directory
    const { root, build } = this.vite.environments.client.config
    const dir = resolve(root, build.outDir, dirname(chunk))
    map.sources = map.sources.map((source: string | null) =>
      source == null || source[0] === '\0' ? source : resolve(dir, source),
    )
    this.bundledSourceMaps.set(file, map)
    return map
  }

  /**
   * Returns the built HTML of a page when the `client` environment is bundled.
   */
  public async readBundledPage(id: string): Promise<string | undefined> {
    const bundledDev = this.vite.environments.client.bundledDev
    if (!bundledDev || !this.bundledPages) {
      return
    }
    await waitForBuildSuccess(bundledDev)
    const name = this.bundledPages.getOutputName(id)
    const file = bundledDev.memoryFiles.get(name)
    if (!file) {
      throw new Error(`The bundle did not produce the "${name}" page.`)
    }
    return typeof file.source === 'string' ? file.source : new TextDecoder().decode(file.source)
  }

  public setServer(vite: Vite.ViteDevServer): void {
    this.vite = vite
  }

  public spawn(project: TestProject): ProjectBrowser {
    if (!this.vite) {
      throw new Error(`Cannot spawn child server without a parent dev server.`)
    }
    const clone = new ProjectBrowser(this, project, '/')
    this.children.add(clone)
    return clone
  }

  public parseErrorStacktrace(e: TestError, options: StackTraceParserOptions = {}): ParsedStack[] {
    return parseErrorStacktrace(e, {
      ...this.stackTraceOptions,
      ...options,
    })
  }

  public parseStacktrace(trace: string, options: StackTraceParserOptions = {}): ParsedStack[] {
    return parseStacktrace(trace, {
      ...this.stackTraceOptions,
      ...options,
    })
  }

  private cdpHandlers = new Map<string, Promise<BrowserServerCDPHandler>>()

  ensureCDPHandler(sessionId: string, rpcId: string): Promise<BrowserServerCDPHandler> {
    let handler = this.cdpHandlers.get(rpcId)
    if (!handler) {
      handler = this.createCDPHandler(sessionId, rpcId)
      this.cdpHandlers.set(rpcId, handler)
      handler.catch(() => {
        if (this.cdpHandlers.get(rpcId) === handler) {
          this.cdpHandlers.delete(rpcId)
        }
      })
    }
    return handler
  }

  private async createCDPHandler(
    sessionId: string,
    rpcId: string,
  ): Promise<BrowserServerCDPHandler> {
    const browserSession = this.vitest._browserSessions.getSession(sessionId)
    if (!browserSession) {
      throw new Error(`Session "${sessionId}" not found.`)
    }

    const browser = browserSession.project.browser!
    const provider = browser.provider
    if (!provider) {
      throw new Error(
        `Browser provider is not defined for the project "${browserSession.project.name}".`,
      )
    }
    if (!provider.getCDPSession) {
      throw new Error(`CDP is not supported by the provider "${provider.name}".`)
    }

    const session = await provider.getCDPSession(sessionId)

    const rpc = (browser.state as BrowserServerState).testers.get(rpcId)
    if (!rpc) {
      throw new Error(`Tester RPC "${rpcId}" was not established.`)
    }

    return new BrowserServerCDPHandler(session, rpc)
  }

  removeCDPHandler(rpcId: string): void {
    this.cdpHandlers.delete(rpcId)
  }

  async formatScripts(scripts: BrowserScript[] | undefined): Promise<HtmlTagDescriptor[]> {
    if (!scripts?.length) {
      return []
    }
    const server = this.vite
    const promises = scripts.map(
      async ({ content, src, async, id, type = 'module' }, index): Promise<HtmlTagDescriptor> => {
        const srcLink = (src ? (await server.pluginContainer.resolveId(src))?.id : undefined) || src
        const transformId =
          srcLink || join(server.config.root, `virtual__${id || `injected-${index}.js`}`)
        await server.moduleGraph.ensureEntryFromUrl(transformId)
        const contentProcessed =
          content && type === 'module'
            ? (await server.pluginContainer.transform(content, transformId)).code
            : content
        return {
          tag: 'script',
          attrs: {
            type,
            ...(async ? { async: '' } : {}),
            ...(srcLink
              ? {
                  src: srcLink.startsWith('http') ? srcLink : slash(`/@fs/${srcLink}`),
                }
              : {}),
          },
          injectTo: 'head',
          children: contentProcessed || '',
        }
      },
    )
    return await Promise.all(promises)
  }

  resolveTesterUrl(pathname: string): { sessionId: string; testFile: string } {
    const [sessionId, testFile] = pathname.slice(this.prefixTesterUrl.length).split('/')
    const decodedTestFile = decodeURIComponent(testFile)
    return { sessionId, testFile: decodedTestFile }
  }
}

type BundledDev = NonNullable<Vite.DevEnvironment['bundledDev']>

// the method is marked as internal in Vite's types
function waitForBuildSuccess(bundledDev: BundledDev): Promise<void> {
  return (
    bundledDev as BundledDev & { _waitForInitialBuildSuccess: () => Promise<void> }
  )._waitForInitialBuildSuccess()
}
