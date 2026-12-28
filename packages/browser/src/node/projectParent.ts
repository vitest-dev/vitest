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
import type { BrowserServerState } from './state'
import { readFile } from 'node:fs/promises'
import { getModuleUrl } from '@vitest/mocker/node'
import { distClientRoot as uiClientRoot } from '@vitest/ui'
import { slash } from '@vitest/utils/helpers'
import { parseErrorStacktrace, parseStacktrace } from '@vitest/utils/source-map'
import { extractSourcemapFromFile } from '@vitest/utils/source-map/node'
import { join, resolve } from 'pathe'
import { BrowserServerCDPHandler } from './cdp'
import builtinCommands from './commands/index'
import { distRoot } from './constants'
import { ProjectBrowser } from './project'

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
  public locatorsUrl: string | undefined
  public stateJs: Promise<string> | string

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
      getUrlId: (url) => this.toId(url),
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

  public setServer(vite: Vite.ViteDevServer): void {
    this.vite = vite
  }

  public get errorCatcherUrl(): string {
    return this.toUrl(resolve(distRoot, 'client/error-catcher.js'))
  }

  public get matchersUrl(): string {
    return this.toUrl(resolve(distRoot, 'expect-element.js'))
  }

  public toUrl(id: string): string {
    return getModuleUrl(this.vite.config.root, slash(id))
  }

  public toId(url: string): string {
    const { moduleGraph } = this.vite.environments.client
    if (moduleGraph.getModuleById(url)) {
      return url
    }
    const path = resolve(this.vite.config.root, url.slice(1))
    if (moduleGraph.getModuleById(path)) {
      return path
    }
    // some browsers (looking at you, safari) don't report queries in stack traces
    // the next best thing is to try the first id that this file resolves to
    const [mod] = moduleGraph.getModulesByFile(path) ?? []
    return mod?.id ?? url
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
                  src: srcLink.startsWith('http') ? srcLink : this.toUrl(srcLink),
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
