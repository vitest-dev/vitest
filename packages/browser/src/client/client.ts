import type { ModuleMocker } from '@vitest/mocker/browser'
import type { BirpcReturn } from 'birpc'
import type { CancelReason } from 'vitest'
import type { MarkOptions } from 'vitest/browser'
import type { WebSocketBrowserEvents, WebSocketBrowserHandlers } from '../types'
import type { IframeOrchestrator } from './orchestrator'
import { parseStructured, stringifyStructured } from '@vitest/utils/serialize'
import { createBirpc } from 'birpc'
import { getBrowserState } from './utils'

const PAGE_TYPE = getBrowserState().type

export const PORT: string = location.port
export const HOST: string = [location.hostname, PORT].filter(Boolean).join(':')
export const RPC_ID: string =
  PAGE_TYPE === 'orchestrator' ? getBrowserState().sessionId : getBrowserState().testerId
const METHOD = getBrowserState().method
export const ENTRY_URL: string = `${
  location.protocol === 'https:' ? 'wss:' : 'ws:'
}//${HOST}/__vitest_browser_api__?type=${PAGE_TYPE}&rpcId=${RPC_ID}&sessionId=${getBrowserState().sessionId}&projectName=${encodeURIComponent(getBrowserState().config.name || '')}&method=${METHOD}&token=${(window as any).VITEST_API_TOKEN || '0'}`

const onCancelCallbacks: ((reason: CancelReason) => void)[] = []

export function onCancel(callback: (reason: CancelReason) => void): () => void {
  onCancelCallbacks.push(callback)
  return () => {
    const index = onCancelCallbacks.indexOf(callback)
    if (index !== -1) {
      onCancelCallbacks.splice(index, 1)
    }
  }
}

let pageMarkHandler: ((name: string, options?: MarkOptions) => Promise<void>) | null = null

export function registerPageMarkHandler(handler: NonNullable<typeof pageMarkHandler>): void {
  pageMarkHandler = handler
}

export interface VitestBrowserClient {
  rpc: BrowserRPC
  ws: WebSocket
  waitForConnection: () => Promise<void>
}

export type BrowserRPC = BirpcReturn<WebSocketBrowserHandlers, WebSocketBrowserEvents>

// ws connection can be established before the orchestrator is fully loaded
// in very rare cases in the preview provider
function waitForOrchestrator() {
  return new Promise<IframeOrchestrator>((resolve, reject) => {
    const type = getBrowserState().type
    if (type !== 'orchestrator') {
      reject(new TypeError('Only orchestrator can create testers.'))
      return
    }

    function check() {
      const orchestrator = getBrowserState().orchestrator
      if (orchestrator) {
        return resolve(orchestrator)
      }
      setTimeout(check)
    }
    check()
  })
}

function createClient() {
  const autoReconnect = true
  const reconnectInterval = 2000
  const reconnectTries = 10
  const connectTimeout = 60000

  let tries = reconnectTries

  const ctx: VitestBrowserClient = {
    ws: new WebSocket(ENTRY_URL),
    waitForConnection,
  } as VitestBrowserClient

  let onMessage: Function

  ctx.rpc = createBirpc<WebSocketBrowserHandlers, WebSocketBrowserEvents>(
    {
      async onCancel(reason) {
        await Promise.all(onCancelCallbacks.map((fn) => fn(reason)))
      },
      async createTesters(options) {
        const orchestrator = await waitForOrchestrator()
        return orchestrator.createTesters(options)
      },
      async cleanupTesters() {
        const orchestrator = await waitForOrchestrator()
        return orchestrator.cleanupTesters()
      },
      cdpEvent(event: string, payload: unknown) {
        const cdp = getBrowserState().cdp
        if (!cdp) {
          return
        }
        cdp.emit(event, payload)
      },
      async pageMark(name, options) {
        if (pageMarkHandler) {
          await pageMarkHandler(name, options)
        }
      },
      async resolveManualMock(url: string) {
        // @ts-expect-error not typed global API
        const mocker = globalThis.__vitest_mocker__ as ModuleMocker | undefined
        const responseId = getBrowserState().sessionId
        if (!mocker) {
          return { url, keys: [], responseId }
        }
        const exports = await mocker.resolveFactoryModule(url)
        const keys = Object.keys(exports)
        return {
          url,
          keys,
          responseId,
        }
      },
    },
    {
      post: (msg) => {
        if (ctx.ws.readyState !== WebSocket.OPEN) {
          throw new Error(
            `[vitest] Cannot send RPC message because WebSocket is not open (readyState: ${ctx.ws.readyState}).`,
          )
        }
        ctx.ws.send(msg)
      },
      on: (fn) => (onMessage = fn),
      serialize: (e) => stringifyStructured(e, { keepUndefined: true }),
      deserialize: (e) => parseStructured(e),
      timeout: -1, // createTesters can take a while
    },
  )

  const pendingConnections = new Map<() => void, ReturnType<typeof setTimeout>>()

  function reconnect(reset = false) {
    if (reset) {
      tries = reconnectTries
    }
    ctx.ws = new WebSocket(ENTRY_URL)
    registerWS()
  }

  function registerWS() {
    ctx.ws.addEventListener('open', () => {
      tries = reconnectTries
      pendingConnections.forEach((timeout, resolve) => {
        clearTimeout(timeout)
        resolve()
      })
      pendingConnections.clear()
    })
    ctx.ws.addEventListener('message', (v) => {
      onMessage(v.data)
    })
    ctx.ws.addEventListener('close', () => {
      // Reject in-flight calls from the closed socket so callers do not hang
      // forever with timeout: -1 after reconnect, while keeping ctx.rpc open.
      ctx.rpc.$rejectPendingCalls(({ method, reject }) => {
        reject(new Error(`[vitest] Browser WebSocket connection closed while calling "${method}".`))
      })
      tries -= 1
      if (autoReconnect && tries > 0) {
        setTimeout(reconnect, reconnectInterval)
      }
    })
  }

  registerWS()

  // checks the current socket on every call: a cached promise would be stale
  // after the socket drops or after a reconnect succeeds
  function waitForConnection() {
    if (ctx.ws.readyState === WebSocket.OPEN) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        pendingConnections.delete(resolve)
        reject(new Error(`Cannot connect to the server in ${connectTimeout / 1000} seconds`))
      }, connectTimeout)
      pendingConnections.set(resolve, timeout)
    })
  }

  return ctx
}

export const client: VitestBrowserClient = createClient()

export * from './channel'
