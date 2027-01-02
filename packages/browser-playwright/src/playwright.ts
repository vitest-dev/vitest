/* oxlint-disable typescript/method-signature-style */

import type { CustomComparatorsRegistry } from '@vitest/browser'
import type { MockedModule } from '@vitest/mocker'
import type {
  Browser,
  BrowserContext,
  BrowserContextOptions,
  ConnectOptions,
  Frame,
  FrameLocator,
  LaunchOptions,
  Page,
  CDPSession as PlaywrightCDPSession,
} from 'playwright'
import type { ResolvedConfig, Rollup } from 'vite'
import type {
  Locator,
  ScreenshotComparatorRegistry,
  ScreenshotMatcherOptions,
} from 'vitest/browser'
import type {
  BrowserCommand,
  BrowserModuleMocker,
  BrowserProvider,
  BrowserProviderCloseOptions,
  BrowserProviderOption,
  CDPSession,
  TestProject,
} from 'vitest/node'
import { defineBrowserProvider } from '@vitest/browser'
import { createManualModuleSource } from '@vitest/mocker/node'
import { resolve } from 'pathe'
import c from 'tinyrainbow'
import { BrowserConnectionError, createDebugger, isCSSRequest } from 'vitest/node'
import commands from './commands'
import { distRoot } from './constants'
import {
  addIdleContext,
  launchDiskContext,
  resetContext,
  takeIdleContext,
  trackOrigins,
} from './instanceContexts'

const debug = createDebugger('vitest:browser:playwright')

const playwrightBrowsers = ['firefox', 'webkit', 'chromium'] as const
type PlaywrightBrowser = (typeof playwrightBrowsers)[number]

// Enable intercepting of requests made by service workers - experimental API is only available in Chromium based browsers
// Requests from service workers are only available on context.route() https://playwright.dev/docs/service-workers-experimental
process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS ??= '1'

export interface PlaywrightProviderOptions {
  /**
   * The options passed down to [`playwright.connect`](https://playwright.dev/docs/api/class-browsertype#browser-type-launch) method.
   * @see {@link https://playwright.dev/docs/api/class-browsertype#browser-type-launch}
   */
  launchOptions?: Omit<LaunchOptions, 'tracesDir'>
  /**
   * The options passed down to [`playwright.connect`](https://playwright.dev/docs/api/class-browsertype#browser-type-connect) method.
   *
   * This is used only if you connect remotely to the playwright instance via a WebSocket connection.
   * @see {@link https://playwright.dev/docs/api/class-browsertype#browser-type-connect}
   */
  connectOptions?: ConnectOptions & {
    wsEndpoint: string
  }
  /**
   * The options passed down to [`browser.newContext`](https://playwright.dev/docs/api/class-browser#browser-new-context) method.
   * @see {@link https://playwright.dev/docs/api/class-browser#browser-new-context}
   */
  contextOptions?: Omit<BrowserContextOptions, 'ignoreHTTPSErrors' | 'serviceWorkers'>
  /**
   * The maximum time in milliseconds to wait for `userEvent` action to complete.
   * @default 0 (no timeout)
   */
  actionTimeout?: number

  /**
   * Use a persistent context instead of a regular browser context.
   * This allows browser state (cookies, localStorage, DevTools settings, etc.) to persist between test runs.
   * When set to `true`, the user data is stored in `./node_modules/.cache/vitest-playwright-user-data`.
   * When set to a string, the value is used as the path to the user data directory.
   *
   * Note: This option is ignored when running tests in parallel (e.g. headless with fileParallelism enabled)
   * because persistent context cannot be shared across parallel sessions.
   * @default false
   * @see {@link https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context}
   */
  persistentContext?: boolean | string

  /**
   * Let an instance take over the browser context of an instance that has finished, if both have the same launch and context options.
   * The modules that the context has already downloaded are not downloaded again.
   *
   * Cookies, permissions and storage are reset in between. Other changes that custom commands make to the context, like `addInitScript`, are kept.
   * @default false
   * @experimental
   */
  reuseInstanceContext?: boolean

  /**
   * Keep the HTTP cache of the browser on the disk instead of in memory. This is faster only if the modules do not fit in the memory cache.
   *
   * Every page gets its own browser process with a temporary profile, which is removed when Vitest closes.
   * This also enables `reuseInstanceContext`.
   * @default false
   * @experimental
   */
  diskCache?: boolean
}

export function playwright(
  options: PlaywrightProviderOptions = {},
): BrowserProviderOption<PlaywrightProviderOptions> {
  for (const name of ['persistentContext', 'connectOptions'] as const) {
    if (options.diskCache && options[name]) {
      throw new Error(
        `The playwright provider does not support "diskCache" together with "${name}".`,
      )
    }
  }
  return defineBrowserProvider({
    name: 'playwright',
    initScripts: [resolve(distRoot, 'locators.js')],
    supportedBrowser: playwrightBrowsers,
    options,
    prewarm(ctx) {
      prewarmBrowser(ctx, options)
    },
    providerFactory(project) {
      return new PlaywrightBrowserProvider(project, options)
    },
  })
}

interface WarmBrowser {
  config: LaunchContext['config']
  promise: Promise<Browser>
  launchOptionsJson: string
  pending: Set<WarmBrowser>
}

// the subset of `TestProject` the launch-option resolution needs; `prewarm`
// runs before the project exists and receives the same shape
interface LaunchContext {
  config: TestProject['config']
  vitest: TestProject['vitest']
}

// The resolved config object is passed unchanged to the eventual TestProject,
// so it identifies the browser this project can adopt.
const warmBrowsers = new WeakMap<LaunchContext['config'], WarmBrowser>()
const pendingWarmBrowsers = new WeakMap<LaunchContext['vitest'], Set<WarmBrowser>>()

// starts importing playwright and launching the browser while the node side
// is still creating the vite server, so the launch latency overlaps it. The
// launch options are resolved by the same code as the real launch — if they
// still differ by the time the provider opens the browser, the warm instance
// is discarded, so this is always safe
function prewarmBrowser(project: LaunchContext, options: PlaywrightProviderOptions): void {
  const browserName = project.config.browser.name
  if (
    options.connectOptions ||
    options.persistentContext ||
    options.diskCache ||
    // don't speculate on debugging flows
    project.vitest.config.inspector.enabled
  ) {
    return
  }
  if (!browserName || !(playwrightBrowsers as readonly string[]).includes(browserName)) {
    return
  }
  if (warmBrowsers.has(project.config)) {
    return
  }
  const pending = getPendingWarmBrowsers(project.vitest)
  const launchOptions = resolveLaunchOptions(
    project.config.browser,
    project.vitest.config.inspector,
    options,
    browserName,
  )
  const entry: WarmBrowser = {
    config: project.config,
    launchOptionsJson: getWarmBrowserKey(browserName, launchOptions),
    pending,
    promise: (async () => {
      debug?.('[%s] prewarming the browser', browserName)
      const playwright = await import('playwright')
      return playwright[browserName as PlaywrightBrowser].launch(launchOptions)
    })(),
  }
  // if the warm launch fails, drop it so the real launch retries
  // and surfaces the error through the normal path
  entry.promise.catch(() => {
    if (warmBrowsers.get(project.config) === entry) {
      warmBrowsers.delete(project.config)
      entry.pending.delete(entry)
    }
  })
  pending.add(entry)
  warmBrowsers.set(project.config, entry)
}

function getWarmBrowserKey(browserName: string, launchOptions: LaunchOptions): string {
  return JSON.stringify([browserName, launchOptions])
}

function getPendingWarmBrowsers(vitest: LaunchContext['vitest']): Set<WarmBrowser> {
  let pending = pendingWarmBrowsers.get(vitest)
  if (!pending) {
    const pendingBrowsers = new Set<WarmBrowser>()
    pending = pendingBrowsers
    pendingWarmBrowsers.set(vitest, pendingBrowsers)
    // Browsers whose projects never initialize a provider (they have no test
    // files to run) are cleaned up when Vitest closes.
    vitest.onClose(() => closeWarmBrowsers(pendingBrowsers))
  }
  return pending
}

// the pool closes an idle instance to start another project; the browser
// process stays warm so the next project adopts it instead of launching one
function keepWarmBrowser(
  project: LaunchContext,
  browser: Promise<Browser>,
  launchOptionsJson: string,
) {
  const pending = getPendingWarmBrowsers(project.vitest)
  const entry: WarmBrowser = {
    config: project.config,
    launchOptionsJson,
    pending,
    promise: browser,
  }
  pending.add(entry)
  warmBrowsers.set(project.config, entry)
}

function takeWarmBrowser(config: LaunchContext['config']): WarmBrowser | undefined {
  const warm = warmBrowsers.get(config)
  if (warm) {
    warmBrowsers.delete(config)
    warm.pending.delete(warm)
  }
  return warm
}

// fewer browsers are prewarmed than there are projects and the pool starts
// projects in test order, so a browser prepared for another project is
// adopted when it is the same browser launched with the same options
function takeAnyWarmBrowser(
  vitest: LaunchContext['vitest'],
  launchOptionsJson: string,
): WarmBrowser | undefined {
  const pending = pendingWarmBrowsers.get(vitest)
  if (!pending) {
    return
  }
  for (const warm of pending) {
    if (warm.launchOptionsJson === launchOptionsJson) {
      pending.delete(warm)
      warmBrowsers.delete(warm.config)
      return warm
    }
  }
}

async function closeWarmBrowsers(pending: Set<WarmBrowser>): Promise<void> {
  const closing = Array.from(pending, (warm) =>
    warm.promise.then((browser) => browser.close()).catch(() => {}),
  )
  pending.clear()
  await Promise.all(closing)
}

function resolveLaunchOptions(
  browser: TestProject['config']['browser'],
  inspector: TestProject['vitest']['config']['inspector'],
  providerOptions: PlaywrightProviderOptions,
  browserName: string,
): LaunchOptions {
  const launchOptions: LaunchOptions = {
    ...providerOptions.launchOptions,
    headless: browser.headless,
  }

  if (browserName === 'firefox') {
    // multiple import maps per document are behind a pref in Firefox 150+
    launchOptions.firefoxUserPrefs = {
      'dom.multiple_import_maps.enabled': true,
      ...launchOptions.firefoxUserPrefs,
    }
  }

  if (typeof browser.trace === 'object' && browser.trace.tracesDir) {
    launchOptions.tracesDir = browser.trace.tracesDir
  }

  if (inspector.enabled) {
    // NodeJS equivalent defaults: https://nodejs.org/en/learn/getting-started/debugging#enable-inspector
    const port = inspector.port || 9229

    launchOptions.args ||= []
    launchOptions.args.push(`--remote-debugging-port=${port}`)
  }

  // start Vitest UI maximized only on supported browsers
  if (browser.ui && browserName === 'chromium') {
    if (!launchOptions.args) {
      launchOptions.args = []
    }
    if (
      !launchOptions.args.includes('--start-maximized') &&
      !launchOptions.args.includes('--start-fullscreen')
    ) {
      launchOptions.args.push('--start-maximized')
    }
  }

  return launchOptions
}

export class PlaywrightBrowserProvider implements BrowserProvider {
  public name = 'playwright' as const
  public supportsParallelism = true

  public browser: Browser | null = null
  public persistentContext: BrowserContext | null = null

  public contexts: Map<string, BrowserContext> = new Map()
  public pages: Map<string, Page> = new Map()
  public mocker: BrowserModuleMocker
  public browserName: PlaywrightBrowser

  private browserPromise: Promise<Browser> | null = null
  // set for a locally launched browser, which can be kept warm for another project
  private launchOptionsJson: string | null = null
  private closing = false
  // an invalidated module stays in the HTTP cache of the contexts that loaded it
  private contextCacheVersions = new WeakMap<BrowserContext, number>()
  private armedContexts = new WeakMap<BrowserContext, Promise<void>>()

  public tracingContexts: Set<string> = new Set()
  public pendingTraces: Map<string, string> = new Map()

  constructor(
    private project: TestProject,
    private options: PlaywrightProviderOptions,
  ) {
    this.browserName = project.config.browser.name as PlaywrightBrowser
    this.mocker = this.createMocker()

    for (const [name, command] of Object.entries(commands)) {
      project.browser!.registerCommand(name as any, command as BrowserCommand)
    }

    // make sure the traces are finished if the test hangs
    process.on('SIGTERM', this.onSIGTERM)
  }

  private get usesDiskCache(): boolean {
    // every page has its own browser process, and they cannot share the debugging port
    return !!this.options.diskCache && !this.project.vitest.config.inspector.enabled
  }

  private get reusesContext(): boolean {
    return this.options.reuseInstanceContext ?? this.usesDiskCache
  }

  private onSIGTERM = () => {
    if (!this.browser) {
      return
    }
    const promises = []
    for (const [trace, contextId] of this.pendingTraces.entries()) {
      promises.push(
        (() => {
          const context = this.contexts.get(contextId)
          return context?.tracing.stopChunk({ path: trace })
        })(),
      )
    }
    return Promise.allSettled(promises)
  }

  private async openBrowser(openBrowserOptions: { parallel: boolean }) {
    await this._throwIfClosing()

    if (this.browserPromise) {
      debug?.('[%s] the browser is resolving, reusing the promise', this.browserName)
      return this.browserPromise
    }

    if (this.browser) {
      debug?.('[%s] the browser is resolved, reusing it', this.browserName)
      return this.browser
    }

    this.browserPromise = (async () => {
      const playwright = await import('playwright')

      const launchOptions = this.getLaunchOptions()

      const inspector = this.project.vitest.config.inspector
      if (inspector.enabled) {
        const port = inspector.port || 9229
        const host = inspector.host || '127.0.0.1'

        if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') {
          this.project.vitest.logger.warn(
            `Custom inspector host "${host}" will be ignored. Chromium only allows remote debugging on localhost.`,
          )
        }
        this.project.vitest.logger.log(`Debugger listening on ws://127.0.0.1:${port}`)
      }

      debug?.(
        '[%s] initializing the browser with launch options: %O',
        this.browserName,
        launchOptions,
      )

      if (this.options.connectOptions) {
        let { wsEndpoint, headers = {}, ...connectOptions } = this.options.connectOptions
        if ('x-playwright-launch-options' in headers) {
          this.project.vitest.logger.warn(
            c.yellow(
              'Detected "x-playwright-launch-options" in connectOptions.headers. Provider config launchOptions is ignored.',
            ),
          )
        } else {
          headers = { ...headers, 'x-playwright-launch-options': JSON.stringify(launchOptions) }
        }
        this.browser = await playwright[this.browserName].connect(wsEndpoint, {
          ...connectOptions,
          headers,
        })
        this.browserPromise = null
        return this.browser
      }

      let persistentContextOption = this.options.persistentContext
      if (persistentContextOption && openBrowserOptions.parallel) {
        persistentContextOption = false
        this.project.vitest.logger.warn(
          c.yellow(
            `The persistentContext option is ignored because tests are running in parallel.`,
          ),
        )
      }
      if (persistentContextOption) {
        const userDataDir =
          typeof this.options.persistentContext === 'string'
            ? this.options.persistentContext
            : './node_modules/.cache/vitest-playwright-user-data'
        // TODO: how to avoid default "about" page?
        this.persistentContext = await playwright[this.browserName].launchPersistentContext(
          userDataDir,
          {
            ...launchOptions,
            ...this.getContextOptions(),
          },
        )
        this.browser = this.persistentContext.browser()!
      } else {
        const launchOptionsJson = getWarmBrowserKey(this.browserName, launchOptions)
        let warm = takeWarmBrowser(this.project.config)
        if (warm && warm.launchOptionsJson !== launchOptionsJson) {
          debug?.('[%s] discarding the prewarmed browser, launch options changed', this.browserName)
          void warm.promise.then((browser) => browser.close()).catch(() => {})
          warm = undefined
        }
        warm ??= takeAnyWarmBrowser(this.project.vitest, launchOptionsJson)
        if (warm) {
          const browser = await warm.promise.catch(() => null)
          if (browser?.isConnected()) {
            debug?.('[%s] adopting the prewarmed browser', this.browserName)
            this.browser = browser
            this.browserPromise = null
            this.launchOptionsJson = launchOptionsJson
            return this.browser
          }
        }
        this.browser = await playwright[this.browserName].launch(launchOptions)
        this.launchOptionsJson = launchOptionsJson
      }
      this.browserPromise = null
      return this.browser
    })()

    return this.browserPromise
  }

  private armInterception(page: Page): Promise<void> {
    if (this.browserName !== 'chromium') {
      return Promise.resolve()
    }
    const context = page.context()
    const armed =
      this.armedContexts.get(context) ??
      this.probeInterception(page).catch((error) => {
        this.armedContexts.delete(context)
        throw error
      })
    this.armedContexts.set(context, armed)
    return armed
  }

  private async probeInterception(page: Page): Promise<void> {
    const probeUrl = '/__vitest_interception_probe__'
    const probePattern = `**${probeUrl}`
    const context = page.context()
    await context.route(probePattern, (route) =>
      route.fulfill({
        status: 204,
        headers: { 'x-vitest-probe': '1' },
      }),
    )
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const intercepted = await page
        .evaluate(
          (url) =>
            fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(1_000) }).then(
              (r) => r.headers.has('x-vitest-probe'),
              () => false,
            ),
          probeUrl,
        )
        .catch(() => false)
      if (intercepted) {
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    await context.unroute(probePattern)
    throw new Error(
      `Cannot verify that ${this.browserName} request interception is active after 5s; module mocks would not apply reliably (#8339)`,
    )
  }

  private createMocker(): BrowserModuleMocker {
    const idPredicates = new Map<string, (url: URL) => boolean>()
    const sessionIds = new Map<string, Set<string>>()

    function createPredicate(url: string) {
      const moduleUrl = new URL(url, 'http://localhost')
      const predicate = (url: URL) => {
        if (url.searchParams.has('_vitest_original')) {
          return false
        }

        // different modules, ignore request
        if (url.pathname !== moduleUrl.pathname) {
          return false
        }

        url.searchParams.delete('t')
        url.searchParams.delete('v')
        url.searchParams.delete('import')

        // different search params, ignore request
        if (url.searchParams.size !== moduleUrl.searchParams.size) {
          return false
        }

        // check that all search params are the same
        for (const [param, value] of url.searchParams.entries()) {
          if (moduleUrl.searchParams.get(param) !== value) {
            return false
          }
        }

        return true
      }
      return { url: moduleUrl.href, predicate }
    }

    // the tester unmocks by path, but the route is registered by the full url
    function predicateKey(sessionId: string, url: string) {
      return `${sessionId}:${new URL(url, 'http://localhost').href}`
    }

    return {
      register: async (sessionId: string, module: MockedModule): Promise<void> => {
        const page = this.getPage(sessionId)
        await this.armInterception(page)
        const { url: moduleUrl, predicate } = createPredicate(module.url)
        const key = predicateKey(sessionId, moduleUrl)
        const existingPredicate = idPredicates.get(key)
        if (existingPredicate) {
          await page.context().unroute(existingPredicate)
        }
        const ids = sessionIds.get(sessionId) ?? new Set<string>()
        ids.add(moduleUrl)
        sessionIds.set(sessionId, ids)
        idPredicates.set(key, predicate)
        await page.context().route(predicate, async (route) => {
          if (module.type === 'manual') {
            const exports = Object.keys(await module.resolve())
            const body = createManualModuleSource(module.url, exports)
            return route.fulfill({
              body,
              headers: getHeaders(this.project.browser!.vite.config),
            })
          }

          // webkit doesn't support redirect responses
          // https://github.com/microsoft/playwright/issues/18318
          const isWebkit = this.browserName === 'webkit'
          if (isWebkit) {
            let url: string
            if (module.type === 'redirect') {
              const redirect = new URL(module.redirect)
              url = redirect.href.slice(redirect.origin.length)
            } else {
              const request = new URL(route.request().url())
              request.searchParams.set('mock', module.type)
              url = request.href.slice(request.origin.length)
            }

            const result = await this.project
              .browser!.vite.transformRequest(decodeURI(url))
              .catch(() => null)
            if (!result) {
              return route.continue()
            }
            let content = result.code
            if (result.map && 'version' in result.map && result.map.mappings) {
              const type = isDirectCSSRequest(url) ? 'css' : 'js'
              content = getCodeWithSourcemap(type, content.toString(), result.map)
            }
            return route.fulfill({
              body: content,
              headers: getHeaders(this.project.browser!.vite.config),
            })
          }

          if (module.type === 'redirect') {
            return route.fulfill({
              status: 302,
              headers: {
                Location: module.redirect,
              },
            })
          } else if (module.type === 'automock' || module.type === 'autospy') {
            const url = new URL(route.request().url())
            url.searchParams.set('mock', module.type)
            return route.fulfill({
              status: 302,
              headers: {
                Location: url.href,
              },
            })
          } else {
            // all types are exhausted
            const _module: never = module
          }
        })
      },
      delete: async (sessionId: string, id: string): Promise<void> => {
        const page = this.getPage(sessionId)
        const key = predicateKey(sessionId, id)
        const predicate = idPredicates.get(key)
        if (predicate) {
          await page
            .context()
            .unroute(predicate)
            .finally(() => idPredicates.delete(key))
        }
      },
      clear: async (sessionId: string): Promise<void> => {
        const page = this.getPage(sessionId)
        const ids = sessionIds.get(sessionId) ?? new Set<string>()
        const promises = Array.from(ids, (id) => {
          const key = predicateKey(sessionId, id)
          const predicate = idPredicates.get(key)
          if (predicate) {
            return page
              .context()
              .unroute(predicate)
              .finally(() => idPredicates.delete(key))
          }
          return null
        })
        await Promise.all(promises).finally(() => sessionIds.delete(sessionId))
      },
    }
  }

  private async createContext(sessionId: string, openBrowserOptions: { parallel: boolean }) {
    await this._throwIfClosing()

    if (this.contexts.has(sessionId)) {
      debug?.('[%s][%s] the context already exists, reusing it', sessionId, this.browserName)
      return this.contexts.get(sessionId)!
    }

    if (this.usesDiskCache) {
      return this.createDiskContext(sessionId)
    }

    const browser = await this.openBrowser(openBrowserOptions)
    await this._throwIfClosing(browser)
    const actionTimeout = this.options.actionTimeout
    const options = this.getContextOptions()
    // TODO: investigate the consequences for Vitest 5
    // else {
    // if UI is disabled, keep the iframe scale to 1
    // options.viewport ??= this.project.config.browser.viewport
    // }
    const cacheVersion = this.project.vitest._browserCacheVersion
    const context =
      this.persistentContext ??
      (await takeIdleContext(browser, this.getContextOptionsJson(), cacheVersion)) ??
      (await browser.newContext(options))
    this.contextCacheVersions.set(context, cacheVersion)
    await this._throwIfClosing(context)
    if (actionTimeout != null) {
      context.setDefaultTimeout(actionTimeout)
    }
    debug?.('[%s][%s] the context is ready', sessionId, this.browserName)
    this.contexts.set(sessionId, context)
    return context
  }

  private async createDiskContext(sessionId: string): Promise<BrowserContext> {
    const { vitest } = this.project
    const cacheVersion = vitest._browserCacheVersion
    const context =
      (await takeIdleContext(vitest, this.getContextOptionsJson(), cacheVersion)) ??
      (await launchDiskContext(vitest, this.browserName, {
        ...this.getLaunchOptions(),
        ...this.getContextOptions(),
      }))
    await this._throwIfClosing(context)
    if (this.options.actionTimeout != null) {
      context.setDefaultTimeout(this.options.actionTimeout)
    }
    this.contextCacheVersions.set(context, cacheVersion)
    this.browser ??= context.browser()
    this.contexts.set(sessionId, context)
    return context
  }

  private getContextOptionsJson(): string {
    return JSON.stringify([
      this.getContextOptions(),
      this.options.actionTimeout,
      // contexts in memory are already separated by the browser they belong to
      this.usesDiskCache && [this.browserName, this.getLaunchOptions()],
    ])
  }

  private getLaunchOptions(): LaunchOptions {
    return resolveLaunchOptions(
      this.project.config.browser,
      this.project.vitest.config.inspector,
      this.options,
      this.browserName,
    )
  }

  private getContextOptions(): BrowserContextOptions {
    const contextOptions = this.options.contextOptions ?? {}
    const options = {
      ...contextOptions,
      ignoreHTTPSErrors: true,
    } satisfies BrowserContextOptions
    // A `null` viewport lets the page adopt the real window size, which is only
    // meaningful for a headed UI. In headless mode there is no real window, so it
    // would inherit the host's device scale factor and produce screenshots that
    // differ from non-UI runs on the same machine.
    if (this.project.config.browser.ui && !this.project.config.browser.headless) {
      options.viewport = null
    }
    return options
  }

  public getPage(sessionId: string): Page {
    const page = this.pages.get(sessionId)
    if (!page) {
      throw new Error(`Page "${sessionId}" not found in ${this.browserName} browser.`)
    }
    return page
  }

  public getCommandsContext(sessionId: string): {
    page: Page
    context: BrowserContext
    frame: () => Promise<Frame>
    readonly iframe: FrameLocator
  } {
    const page = this.getPage(sessionId)
    return {
      page,
      context: this.contexts.get(sessionId)!,
      frame(): Promise<Frame> {
        return new Promise<Frame>((resolve, reject) => {
          const frame = page.frame('vitest-iframe')
          if (frame) {
            return resolve(frame)
          }

          const timeout = setTimeout(() => {
            const err = new Error(
              `Cannot find "vitest-iframe" on the page. This is a bug in Vitest, please report it.`,
            )
            reject(err)
          }, 1000).unref()
          page.on('frameattached', (frame) => {
            clearTimeout(timeout)
            resolve(frame)
          })
        })
      },
      get iframe(): FrameLocator {
        return page.frameLocator('[data-vitest="true"]')!
      },
    }
  }

  private async openBrowserPage(sessionId: string, url: string, options: { parallel: boolean }) {
    await this._throwIfClosing()

    if (this.pages.has(sessionId)) {
      debug?.('[%s][%s] the page already exists, closing the old one', sessionId, this.browserName)
      const page = this.pages.get(sessionId)!
      await page.close()
      this.pages.delete(sessionId)
    }

    const context = await this.createContext(sessionId, options)
    if (this.reusesContext) {
      trackOrigins(context, new URL(url).origin)
    }
    const page = await context.newPage()
    debug?.('[%s][%s] the page is ready', sessionId, this.browserName)
    await this._throwIfClosing(page)
    this.pages.set(sessionId, page)

    // fail the run immediately with an attributed error; otherwise the crash
    // is only visible as a websocket disconnect, if the browser closes it at all
    page.on('crash', () => {
      debug?.('[%s][%s] the page crashed', sessionId, this.browserName)
      const session = this.project.vitest._browserSessions.getSession(sessionId)
      session?.fail(
        new BrowserConnectionError(
          `The ${this.browserName} page crashed while running tests. This can happen if the browser ran out of memory.`,
        ),
      )
    })

    if (process.env.VITEST_PW_DEBUG) {
      page.on('requestfailed', (request) => {
        console.error(
          '[PW Error]',
          request.resourceType(),
          'request failed for',
          request.url(),
          'url:',
          request.failure()?.errorText,
        )
      })
    }

    return page
  }

  async openPage(sessionId: string, url: string, options: { parallel: boolean }): Promise<void> {
    debug?.('[%s][%s] creating the browser page for %s', sessionId, this.browserName, url)
    const browserPage = await this.openBrowserPage(sessionId, url, options)
    debug?.('[%s][%s] browser page is created, opening %s', sessionId, this.browserName, url)
    await browserPage.goto(url, { timeout: 0 })
    await this._throwIfClosing(browserPage)
  }

  private async _throwIfClosing(disposable?: { close: () => Promise<void> }) {
    if (this.closing) {
      debug?.(
        '[%s] provider was closed, cannot perform the action on %s',
        this.browserName,
        String(disposable),
      )
      await disposable?.close()
      throw new Error(`[vitest] The provider was closed.`)
    }
  }

  async getCDPSession(sessionid: string): Promise<CDPSession> {
    const page = this.getPage(sessionid)
    const cdp = await page.context().newCDPSession(page)
    return {
      send: cdp.send.bind(cdp),
      on: cdp.on.bind(cdp),
      off: cdp.off.bind(cdp),
      once: cdp.once.bind(cdp),
      // For now this isn't typed as CDPSession but exposed only for `maybeCollectChromiumGarbage`
      detach: cdp.detach.bind(cdp),
    } as any // overloaded CDPSession type is too tricky in monorepo
  }

  async close(options?: BrowserProviderCloseOptions): Promise<void> {
    process.off('SIGTERM', this.onSIGTERM)

    debug?.('[%s] closing provider', this.browserName)
    this.closing = true
    // a prewarmed browser that was never adopted must not outlive the provider
    const warm = takeWarmBrowser(this.project.config)
    if (warm) {
      void warm.promise.then((browser) => browser.close()).catch(() => {})
    }
    if (this.browserPromise) {
      await this.browserPromise
      this.browserPromise = null
    }
    const browser = this.browser
    this.browser = null
    if (this.usesDiskCache) {
      await (options?.keepWarm && this.reusesContext
        ? this.releaseContexts(this.project.vitest)
        : this.closeContexts())
      return
    }
    const keepWarm = options?.keepWarm && browser && this.launchOptionsJson && browser.isConnected()
    const closed =
      keepWarm && this.reusesContext ? this.releaseContexts(browser) : this.closeContexts()
    if (keepWarm && this.launchOptionsJson) {
      // registered before the contexts are closed, so the project that takes
      // over the pool slot finds the browser right away and waits for it
      const kept = closed.then(
        () => browser,
        async (error) => {
          await browser.close().catch(() => {})
          throw error
        },
      )
      keepWarmBrowser(this.project, kept, this.launchOptionsJson)
      await kept
      debug?.('[%s] provider is closed, the browser is kept warm', this.browserName)
      return
    }
    await closed
    await browser?.close()
    debug?.('[%s] provider is closed', this.browserName)
  }

  private async releaseContexts(owner: object): Promise<void> {
    const options = this.getContextOptions()
    const optionsJson = this.getContextOptionsJson()
    const released = Array.from(this.contexts, async ([sessionId, context]) => {
      const reset = this.releaseContext(sessionId, context, options)
      const cacheVersion = this.contextCacheVersions.get(context)
      // registered before the reset, so the next instance waits for it
      if (cacheVersion === this.project.vitest._browserCacheVersion) {
        addIdleContext(owner, { context: reset, optionsJson, cacheVersion })
      } else {
        await reset.then((context) => context?.close())
      }
      await reset
    })
    this.pages.clear()
    this.contexts.clear()
    await Promise.all(released)
  }

  private async releaseContext(
    sessionId: string,
    context: BrowserContext,
    options: BrowserContextOptions,
  ): Promise<BrowserContext | undefined> {
    const page = this.pages.get(sessionId)
    if (page && !this.tracingContexts.has(sessionId)) {
      try {
        if (await resetContext(context, page, options, this.browserName)) {
          return context
        }
      } catch (error) {
        debug?.('[%s][%s] failed to reset the context: %s', sessionId, this.browserName, error)
      }
    }
    await context.close().catch(() => {})
  }

  private async closeContexts(): Promise<void> {
    await Promise.all(Array.from(this.pages.values(), (p) => p.close()))
    this.pages.clear()
    if (this.persistentContext) {
      await this.persistentContext.close()
    } else {
      await Promise.all(Array.from(this.contexts.values(), (c) => c.close()))
    }
    this.contexts.clear()
  }
}

function getHeaders(config: ResolvedConfig) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/javascript',
  }

  for (const name in config.server.headers) {
    headers[name] = String(config.server.headers[name]!)
  }
  return headers
}

function getCodeWithSourcemap(type: 'js' | 'css', code: string, map: Rollup.SourceMap): string {
  if (type === 'js') {
    code += `\n//# sourceMappingURL=${genSourceMapUrl(map)}`
  } else if (type === 'css') {
    code += `\n/*# sourceMappingURL=${genSourceMapUrl(map)} */`
  }

  return code
}

function genSourceMapUrl(map: Rollup.SourceMap | string): string {
  if (typeof map !== 'string') {
    map = JSON.stringify(map)
  }
  return `data:application/json;base64,${Buffer.from(map).toString('base64')}`
}

const directRequestRE = /[?&]direct\b/

function isDirectCSSRequest(request: string): boolean {
  return isCSSRequest(request) && directRequestRE.test(request)
}

declare module 'vitest/node' {
  export interface BrowserCommandContext {
    page: Page
    frame(): Promise<Frame>
    iframe: FrameLocator
    context: BrowserContext
  }

  export interface _BrowserNames {
    playwright: PlaywrightBrowser
  }

  export interface ToMatchScreenshotOptions
    extends
      Omit<ScreenshotMatcherOptions, 'comparatorName' | 'comparatorOptions'>,
      CustomComparatorsRegistry {}

  export interface ToMatchScreenshotComparators extends ScreenshotComparatorRegistry {}
}

type PWHoverOptions = NonNullable<Parameters<Page['hover']>[1]>
type PWClickOptions = NonNullable<Parameters<Page['click']>[1]>
type PWDoubleClickOptions = NonNullable<Parameters<Page['dblclick']>[1]>
type PWFillOptions = NonNullable<Parameters<Page['fill']>[2]>
type PWScreenshotOptions = NonNullable<Parameters<Page['screenshot']>[0]>
type PWSelectOptions = NonNullable<Parameters<Page['selectOption']>[2]>
type PWDragAndDropOptions = NonNullable<Parameters<Page['dragAndDrop']>[2]>
type PWSetInputFiles = NonNullable<Parameters<Page['setInputFiles']>[2]>
// Must be re-aliased here or rollup-plugin-dts removes the import alias and you end up with a circular reference
type PWCDPSession = Pick<PlaywrightCDPSession, 'send' | 'on' | 'off' | 'once'>

export { type PWCDPSession as CDPSession }

declare module 'vitest/browser' {
  export interface UserEventHoverOptions extends PWHoverOptions {}
  export interface UserEventClickOptions extends PWClickOptions {}
  export interface UserEventDoubleClickOptions extends PWDoubleClickOptions {}
  export interface UserEventTripleClickOptions extends PWClickOptions {}
  export interface UserEventFillOptions extends PWFillOptions {}
  export interface UserEventSelectOptions extends PWSelectOptions {}
  export interface UserEventDragAndDropOptions extends PWDragAndDropOptions {}
  export interface UserEventUploadOptions extends PWSetInputFiles {}

  export interface ScreenshotOptions extends Omit<PWScreenshotOptions, 'mask'> {
    mask?: ReadonlyArray<Element | Locator> | undefined
  }

  export interface CDPSession extends PWCDPSession {}
}
