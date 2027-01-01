import type { Context as OTELContext } from '@opentelemetry/api'
import type {
  GlobalChannelIncomingEvent,
  IframeChannelEvent,
  IframeChannelOutgoingEvent,
  IframeReceivedEvent,
  IframeViewportDoneEvent,
  IframeViewportFailEvent,
} from '@vitest/browser/client'
import type { BrowserTesterOptions, SerializedConfig } from 'vitest'
import type { FileSpecification } from 'vitest/internal/browser'
import { channel, client, globalChannel } from '@vitest/browser/client'
import { relative } from 'pathe'
import { Traces } from 'vitest/internal/traces'
// This needs to be tree shaken properly to not include the whole runner by accident
import { generateFileHash } from '../../../vitest/src/utils/tasks.js'
import { getUiAPI } from './ui'
import { getBrowserState, getConfig, supportsLateImportMaps } from './utils'

const ID_ALL = '__vitest_all__'
// the next document gets this long to fire "load" before the unload counts as a broken iframe
const IFRAME_UNLOAD_TIMEOUT = 5_000

export class IframeOrchestrator {
  private cancelled = false
  private recreateNonIsolatedIframe = false
  private iframes = new Map<string, HTMLIFrameElement>()
  private readyIframes = new Set<string>()
  private readyWaiters = new Map<string, { resolve: () => void; reject: (error: Error) => void }>()
  private messageId = 0

  public eventTarget: EventTarget = new EventTarget()

  private traces: Traces

  constructor() {
    debug('init orchestrator', getBrowserState().sessionId)

    const traceView = getConfig().browser.traceView
    if (traceView.enabled) {
      let domSnapshot: Promise<typeof import('rrweb-snapshot')> | undefined
      getBrowserState().loadBrowserTraceDomSnapshot = () => {
        if (!domSnapshot) {
          domSnapshot = import('rrweb-snapshot')
          // a load failure surfaces in the tester that awaits this
          domSnapshot.catch(() => {})
        }
        return domSnapshot
      }
      // 'failure-only' loads it at the first failure instead
      if (traceView.mode === 'on') {
        void getBrowserState().loadBrowserTraceDomSnapshot!()
      }
    }

    const otelConfig = getBrowserState().config.openTelemetry
    this.traces = new Traces({
      enabled: !!(otelConfig?.enabled && otelConfig.browserSdkPath),
      sdkPath: `/@fs/${otelConfig?.browserSdkPath}`,
    })

    channel.addEventListener('message', (e) => this.onIframeEvent(e))
    globalChannel.addEventListener('message', (e) => this.onGlobalChannelEvent(e))

    // Notify the server once the websocket is ready without blocking orchestrator creation.
    void client
      .waitForConnection()
      .then(() => client.rpc.onOrchestratorReady({ lateImportMaps: supportsLateImportMaps() }))
      .catch((error) => {
        debug('failed to notify orchestrator readiness', error)
      })
  }

  public async createTesters(options: BrowserTesterOptions): Promise<void> {
    await this.traces.waitInit()
    this.traces.recordInitSpan(this.traces.getContextFromCarrier(getBrowserState().otelCarrier))
    const orchestratorSpan = this.traces.startContextSpan(
      'vitest.browser.orchestrator.run',
      this.traces.getContextFromCarrier(options.otelCarrier),
    )
    orchestratorSpan.span.setAttributes({
      'vitest.browser.files': options.files.map((f) => f.filepath),
    })
    // tester iframes have their own time origin
    const startTime = performance.timeOrigin + performance.now()

    this.cancelled = false

    const config = getConfig()
    debug('create testers', ...options.files.join(', '))
    const container = await getContainer(config)

    if (config.browser.ui) {
      container.setAttribute('data-ready', 'true')
      // in non-isolated mode this will also remove the iframe,
      // so we only do this once
      if (container.textContent) {
        container.textContent = ''
      }
    }

    const ui = getUiAPI()
    ui?.setIframeRunning?.(true)
    try {
      if (config.isolate === false) {
        ui?.setIframeTest?.()
        await this.runNonIsolatedTests(container, options, startTime, orchestratorSpan.context)
        return
      }

      this.iframes.forEach((iframe) => iframe.remove())
      this.iframes.clear()
      this.readyIframes.clear()
      this.readyWaiters.clear()

      for (const file of options.files) {
        if (this.cancelled) {
          return
        }

        debug('create iframe', file.filepath)
        ui?.setIframeTest?.()

        await this.runIsolatedTestInIframe(
          container,
          file,
          options,
          startTime,
          orchestratorSpan.context,
        )
      }
    } finally {
      ui?.setIframeRunning?.(false)
      orchestratorSpan.span.end()
      // The orchestrator has no teardown hook, so flush traces after each run.
      await this.traces.flush()
    }
  }

  public async cleanupTesters(): Promise<void> {
    const config = getConfig()
    if (config.isolate) {
      // isolated mode assigns filepaths as ids
      const files = Array.from(this.iframes.keys())
      // when the run is completed, show the last file in the UI
      const ui = getUiAPI()
      if (ui && files[0]) {
        const id = generateFileId(files[0])
        ui.setCurrentFileId(id)
      }
      return
    }
    // we only cleanup non-isolated iframe because
    // in isolated mode every iframe is cleaned up after the test
    const iframe = this.iframes.get(ID_ALL)
    if (!iframe) {
      return
    }
    await this.sendEventToIframe({
      event: 'cleanup',
      iframeId: ID_ALL,
    })
    this.recreateNonIsolatedIframe = true
  }

  private async runNonIsolatedTests(
    container: HTMLDivElement,
    options: BrowserTesterOptions,
    startTime: number,
    otelContext: OTELContext,
  ) {
    if (this.recreateNonIsolatedIframe) {
      // recreate a new non-isolated iframe during watcher reruns
      // because we called "cleanup" in the previous run
      // the iframe is not removed immediately to let the user see the last test
      this.recreateNonIsolatedIframe = false
      this.removeIframe(ID_ALL)
      debug('recreate non-isolated iframe')
    }

    if (!this.iframes.has(ID_ALL)) {
      debug('preparing non-isolated iframe')
      await this.prepareIframe(container, ID_ALL, startTime, otelContext)
    }

    const config = getConfig()
    const { width, height } = config.browser.viewport

    await setIframeViewport(width, height)
    debug('run non-isolated tests', options.files.join(', '))
    await this.sendEventToIframe({
      event: 'execute',
      iframeId: ID_ALL,
      files: options.files,
      method: options.method,
      context: options.providedContext,
      concurrencyId: options.concurrencyId,
      workerId: options.workerId,
    })
    debug('finished running tests', options.files.join(', '))
    // we don't cleanup here because in non-isolated mode
    // it is done after all tests finished running
  }

  private async runIsolatedTestInIframe(
    container: HTMLDivElement,
    spec: FileSpecification,
    options: BrowserTesterOptions,
    startTime: number,
    otelContext: OTELContext,
  ) {
    const config = getConfig()
    const { width, height } = config.browser.viewport

    const file = spec.filepath

    if (this.iframes.has(file)) {
      this.removeIframe(file)
    }

    await this.prepareIframe(container, file, startTime, otelContext)
    await setIframeViewport(width, height)
    // running tests after the "prepare" event
    await this.sendEventToIframe({
      event: 'execute',
      files: [spec],
      method: options.method,
      iframeId: file,
      context: options.providedContext,
      concurrencyId: options.concurrencyId,
      workerId: options.workerId,
    })
    // perform "cleanup" to cleanup resources and calculate the coverage
    await this.sendEventToIframe({
      event: 'cleanup',
      iframeId: file,
    })
  }

  private dispatchIframeError(error: Error) {
    const event = new CustomEvent('iframeerror', { detail: error })
    this.eventTarget.dispatchEvent(event)
    return error
  }

  private async prepareIframe(
    container: HTMLDivElement,
    iframeId: string,
    startTime: number,
    otelContext: OTELContext,
  ) {
    const iframe = this.createTestIframe(iframeId)
    container.appendChild(iframe)

    await new Promise<void>((resolve, reject) => {
      iframe.onload = () => {
        const href = this.getIframeHref(iframe)
        debug('iframe loaded with href', href)
        this.iframeLoads.set(iframe, (this.iframeLoads.get(iframe) ?? 0) + 1)
        if (href !== iframe.src) {
          reject(this.dispatchIframeError(this.createConnectError(iframe, href)))
        } else if (this.iframes.has(iframeId)) {
          const events = this.iframeEvents.get(iframe)
          if (events?.size) {
            this.dispatchIframeError(
              new Error(this.createWarningMessage(iframeId, 'during a test')),
            )
          } else {
            this.warnReload(iframe, iframeId)
            this.watchUnload(iframe, iframeId)
          }
        } else {
          this.iframes.set(iframeId, iframe)
          this.watchUnload(iframe, iframeId)
          this.waitForReady(iframeId)
            .then(() =>
              this.sendEventToIframe({
                event: 'prepare',
                iframeId,
                startTime,
                otelCarrier: this.traces.getContextCarrier(otelContext),
              }),
            )
            .then(resolve, (error) => reject(this.dispatchIframeError(error)))
        }
      }
      iframe.onerror = (e) => {
        if (typeof e === 'string') {
          reject(this.dispatchIframeError(new Error(e)))
        } else if (e instanceof ErrorEvent) {
          reject(this.dispatchIframeError(e.error))
        } else {
          reject(this.dispatchIframeError(new Error(`Cannot load the iframe ${iframeId}.`)))
        }
      }
    })
    return iframe
  }

  private markReady(iframeId: string) {
    this.readyIframes.add(iframeId)

    const waiter = this.readyWaiters.get(iframeId)
    if (waiter) {
      this.readyWaiters.delete(iframeId)
      waiter.resolve()
    }
  }

  private waitForReady(iframeId: string): Promise<void> {
    if (this.readyIframes.has(iframeId)) {
      return Promise.resolve()
    }

    return new Promise<void>((resolve, reject) => {
      const timeout = getIframeTimeout()
      // the tester reports readiness as soon as its module evaluates; if it
      // never does (e.g. it threw during bootstrap), don't wait forever
      const timer = setTimeout(() => {
        this.readyWaiters.delete(iframeId)
        reject(
          new Error(
            `The iframe "${iframeId}" did not become ready within ${timeout}ms. ` +
              `The tester likely failed to initialize, check the browser console for errors.`,
          ),
        )
      }, timeout)

      this.readyWaiters.set(iframeId, {
        resolve: () => {
          clearTimeout(timer)
          resolve()
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
    })
  }

  private removeIframe(iframeId: string) {
    const iframe = this.iframes.get(iframeId)
    this.iframes.delete(iframeId)
    this.readyIframes.delete(iframeId)
    const waiter = this.readyWaiters.get(iframeId)
    if (waiter) {
      this.readyWaiters.delete(iframeId)
      // surface an error instead of silently abandoning whoever awaits readiness
      waiter.reject(new Error(`The iframe "${iframeId}" was removed before it became ready.`))
    }
    iframe?.remove()
  }

  private loggedIframe = new WeakSet<HTMLIFrameElement>()
  private iframeLoads = new WeakMap<HTMLIFrameElement, number>()

  private createConnectError(iframe: HTMLIFrameElement, href: string | undefined) {
    return new Error(
      `Cannot connect to the iframe. ` +
        `Did you change the location or submitted a form? ` +
        "If so, don't forget to call `event.preventDefault()` to avoid reloading the page.\n\n" +
        `Received URL: ${href || 'unknown due to CORS'}\nExpected: ${iframe.src}`,
    )
  }

  // Firefox and WebKit fire no "load" for a document that failed to load
  // (an empty response, a refused connection), so the tester that navigated
  // away during a test would keep the run waiting forever
  private watchUnload(iframe: HTMLIFrameElement, iframeId: string) {
    const loads = this.iframeLoads.get(iframe) ?? 0
    iframe.contentWindow?.addEventListener('pagehide', (event) => {
      // tests can dispatch their own "pagehide"
      if (!event.isTrusted) {
        return
      }
      setTimeout(() => {
        if (
          this.iframes.get(iframeId) !== iframe ||
          !this.iframeEvents.get(iframe)?.size ||
          this.iframeLoads.get(iframe) !== loads
        ) {
          return
        }
        this.dispatchIframeError(this.createConnectError(iframe, this.getIframeHref(iframe)))
      }, IFRAME_UNLOAD_TIMEOUT)
    })
  }

  private createWarningMessage(iframeId: string, location: string) {
    return (
      `The iframe${iframeId === ID_ALL ? '' : ` for "${iframeId}"`} was reloaded ${location}. ` +
      `This can lead to unexpected behavior during tests, duplicated test results or tests hanging.\n\n` +
      `Make sure that your test code does not change window's location, submit forms without preventing default behavior, or imports unoptimized dependencies.\n` +
      `If you are using a framework that manipulates browser history (like React Router), consider using memory-based routing for tests. ` +
      `If you think this is a false positive, open an issue with a reproduction: https://github.com/vitest-dev/vitest/issues/new`
    )
  }

  private warnReload(iframe: HTMLIFrameElement, iframeId: string) {
    if (this.loggedIframe.has(iframe)) {
      return
    }
    this.loggedIframe.add(iframe)
    const message = `\x1B[41m WARNING \x1B[49m ${this.createWarningMessage(iframeId, 'multiple times')}`

    client.rpc
      .sendLog('run', {
        type: 'stderr',
        time: Date.now(),
        content: message,
        size: message.length,
        taskId: iframeId === ID_ALL ? undefined : generateFileId(iframeId),
      })
      .catch(() => {
        /* ignore */
      })
  }

  private getIframeHref(iframe: HTMLIFrameElement) {
    try {
      // same origin iframe has contentWindow
      // same origin trusted iframe (where tests can run)
      // also allows accessing "location"
      return iframe.contentWindow?.location.href
    } catch {
      // looks like this iframe is not a tester.html
      return undefined
    }
  }

  private createTestIframe(iframeId: string) {
    const iframe = document.createElement('iframe')
    const src = `/?sessionId=${getBrowserState().sessionId}&iframeId=${encodeURIComponent(iframeId)}`
    const config = getConfig()

    iframe.setAttribute('loading', 'eager')
    iframe.setAttribute('src', src)
    iframe.setAttribute('data-vitest', 'true')
    iframe.setAttribute('allowfullscreen', 'true')
    iframe.setAttribute('allow', 'clipboard-write;')
    iframe.setAttribute('name', 'vitest-iframe')

    iframe.style.setProperty('border', 'none')
    iframe.style.setProperty('background-color', '#fff')
    iframe.style.setProperty('width', 'var(--viewport-width)')
    iframe.style.setProperty('height', 'var(--inner-height, var(--viewport-height))')

    // scale the iframe to fit the UI; without the UI the provider resizes the page
    // to fit the iframe, except preview, which cannot resize the window
    if (config.browser.ui || getBrowserState().provider === 'preview') {
      if (config.browser.name !== 'firefox') {
        iframe.style.setProperty(
          'transform',
          'scale(min(1, calc(100cqw / var(--viewport-width)), calc(100cqh / var(--viewport-height))))',
        )
      } else {
        // Firefox cannot resolve relative units like `cqw` directly inside `atan2()`
        // Storing it in a CSS variable first forces Firefox to resolve `100cqw` to an absolute pixel value
        iframe.style.setProperty('--container-width', '100cqw')
        iframe.style.setProperty('--container-height', '100cqh')
        // Firefox does not support typed arithmetic (divisions between typed values): https://bugzilla.mozilla.org/show_bug.cgi?id=1264520
        // `tan(atan2(a, b))` produces a unit-less `a / b` ratio:
        //  - `atan2()` accepts two lengths and returns an `<angle>`
        //  - `tan()` converts it back to a unit-less `<number>`
        iframe.style.setProperty(
          'transform',
          'scale(min(1, tan(atan2(var(--container-width), var(--viewport-width))), tan(atan2(var(--container-height), var(--viewport-height)))))',
        )
      }

      iframe.style.setProperty('transform-origin', 'top left')
    }

    return iframe
  }

  private async onGlobalChannelEvent(e: MessageEvent<GlobalChannelIncomingEvent>) {
    debug('global channel event', JSON.stringify(e.data))
    switch (e.data.type) {
      case 'cancel': {
        this.cancelled = true
        break
      }
    }
  }

  private async onIframeEvent(e: MessageEvent<IframeChannelEvent>) {
    debug('iframe event', JSON.stringify(e.data))
    switch (e.data.event) {
      case 'ready': {
        this.markReady(e.data.iframeId)
        break
      }
      case 'viewport': {
        const { width, height, iframeId: id } = e.data
        const iframe = this.iframes.get(id)
        if (!iframe) {
          const error = `Cannot find iframe with id ${id}`
          channel.postMessage({
            event: 'viewport:fail',
            iframeId: id,
            error,
          } satisfies IframeViewportFailEvent)
          await client.rpc.onUnhandledError(
            {
              name: 'Teardown Error',
              message: error,
            },
            'Teardown Error',
          )
          break
        }
        try {
          await setIframeViewport(width, height)
        } catch (error: any) {
          channel.postMessage({
            event: 'viewport:fail',
            iframeId: id,
            error: error.message,
          } satisfies IframeViewportFailEvent)
          break
        }
        channel.postMessage({
          event: 'viewport:done',
          iframeId: id,
        } satisfies IframeViewportDoneEvent)
        break
      }
      default: {
        // ignore acknowledgements and responses to events we sent
        const event = e.data.event
        if (
          typeof event === 'string' &&
          (event.startsWith('response:') || event.startsWith('ack:'))
        ) {
          break
        }

        await client.rpc.onUnhandledError(
          {
            name: 'Unexpected Event',
            message: `Unexpected event: ${(e.data as any).event}`,
          },
          'Unexpected Event',
        )
      }
    }
  }

  private iframeEvents = new WeakMap<HTMLIFrameElement, Set<string>>()

  private async sendEventToIframe(event: IframeChannelOutgoingEvent): Promise<void> {
    const iframe = this.iframes.get(event.iframeId)
    if (!iframe) {
      throw new Error(`Cannot find iframe with id ${event.iframeId}`)
    }
    let events = this.iframeEvents.get(iframe)
    if (!events) {
      events = new Set()
      this.iframeEvents.set(iframe, events)
    }
    events.add(event.event)

    const messageId = this.messageId++
    channel.postMessage({ ...event, messageId } satisfies IframeReceivedEvent)

    return new Promise<void>((resolve, reject) => {
      let ackTimer: ReturnType<typeof setTimeout>

      const cleanupEvents = () => {
        clearTimeout(ackTimer)
        channel.removeEventListener('message', onReceived)
        this.eventTarget.removeEventListener('iframeerror', onError)
        events!.delete(event.event)
      }

      // The tester acknowledges the message as soon as it receives it, then
      // sends the actual response once the work is done. We only time out
      // waiting for the acknowledgement: it proves the tester is alive, after
      // which the work (e.g. running a whole test file) may take any amount of
      // time, so there is intentionally no deadline on the response itself.
      const timeout = getIframeTimeout()
      ackTimer = setTimeout(() => {
        cleanupEvents()
        reject(
          new Error(
            `The iframe "${event.iframeId}" did not acknowledge the "${event.event}" message within ${timeout}ms. ` +
              `The tester might have crashed, been removed, or be blocked by a long synchronous task.`,
          ),
        )
      }, timeout)

      function onReceived(e: MessageEvent) {
        if (e.data.iframeId !== event.iframeId || e.data.messageId !== messageId) {
          return
        }
        if (e.data.event === `ack:${event.event}`) {
          // alive and processing: wait for the response without a deadline
          clearTimeout(ackTimer)
          return
        }
        if (e.data.event === `response:${event.event}`) {
          cleanupEvents()
          if (e.data.error) {
            reject(new Error(e.data.error))
          } else {
            resolve()
          }
        }
      }

      function onError(e: Event) {
        cleanupEvents()
        reject((e as CustomEvent).detail)
      }

      this.eventTarget.addEventListener('iframeerror', onError)
      channel.addEventListener('message', onReceived)
    })
  }
}

const orchestrator = new IframeOrchestrator()
getBrowserState().orchestrator = orchestrator

async function getContainer(config: SerializedConfig): Promise<HTMLDivElement> {
  if (config.browser.ui) {
    const element = document.querySelector('#tester-ui')
    if (!element) {
      return new Promise<HTMLDivElement>((resolve) => {
        queueMicrotask(() => {
          resolve(getContainer(config))
        })
      })
    }
    return element as HTMLDivElement
  }
  return document.querySelector('#vitest-tester') as HTMLDivElement
}

function generateFileId(file: string) {
  const config = getConfig()
  const path = relative(config.root, file)
  return generateFileHash(path, config.name, {
    typecheck: config.pool === 'typescript',
    __vitest_label__: config.mergeReportsLabel,
  })
}

let currentViewport: { width: number; height: number } | undefined

async function setIframeViewport(width: number, height: number) {
  const ui = getUiAPI()

  if (ui) {
    await ui.setIframeViewport(width, height)
  } else {
    document.body.style.setProperty('--viewport-width', `${width}px`)
    document.body.style.setProperty('--viewport-height', `${height}px`)

    if (getBrowserState().provider === 'preview') {
      return
    }

    // playwright emulates the viewport per page, so it keeps its size
    // between test files and the command round trip is only needed when
    // the size actually changes; other providers resize the window, which
    // outside code can move under us, so they always re-pin
    const cacheable = getBrowserState().provider === 'playwright'
    if (cacheable && currentViewport?.width === width && currentViewport?.height === height) {
      return
    }

    await client.rpc.triggerCommand(getBrowserState().sessionId, '__vitest_viewport', undefined, [
      { width, height },
    ])
    currentViewport = cacheable ? { width, height } : undefined
  }
}

function debug(...args: unknown[]) {
  const debug = getConfig().env.VITEST_BROWSER_DEBUG
  if (debug && debug !== 'false') {
    client.rpc.debug(...args.map(String))
  }
}

// Liveness timeout for tester iframes (readiness and message acknowledgement),
// not a timeout for the test work itself. Overridable via the `VITEST_BROWSER_IFRAME_TIMEOUT`
// env in case a tester legitimately needs longer to boot or acknowledge.
function getIframeTimeout(): number {
  return Number(getConfig().env.VITEST_BROWSER_IFRAME_TIMEOUT) || 60_000
}
