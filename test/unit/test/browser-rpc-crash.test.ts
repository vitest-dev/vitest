import { createServer } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserConnectionError } from 'vitest/node'
import { setupBrowserRpc } from '../../../packages/browser/src/node/rpc'
import { BrowserSessions } from '../../../packages/vitest/src/node/browser/sessions'

function setupTestServer(options?: { isCancelling?: boolean }) {
  const httpServer = createServer()
  const sessions = new BrowserSessions()
  const orchestrators = new Map<string, any>()
  const testers = new Map<string, any>()
  const poolReject = vi.fn()

  const project = {
    name: 'browser',
    config: {
      browser: { connectTimeout: 5000 },
      api: { allowExec: true, allowWrite: true },
    },
    vitest: {
      config: {
        browser: { connectTimeout: 5000 },
        api: { allowExec: true, allowWrite: true },
      },
      onCancel: () => () => {},
    },
    browser: {
      provider: {},
      state: { orchestrators, testers },
      config: { browser: { connectTimeout: 5000 } },
      commands: {},
    },
  } as any

  const vitest = {
    config: { api: { token: 'test-token' } },
    logger: { warn: vi.fn() },
    state: { catchError: vi.fn() },
    isCancelling: options?.isCancelling ?? false,
    _browserSessions: sessions,
    getProjectByName: () => project,
    onCancel: () => () => {},
  }

  const globalServer = {
    vite: { httpServer },
    vitest,
    removeCDPHandler: vi.fn(),
  } as any

  setupBrowserRpc(globalServer, {} as any, new Map())

  return {
    httpServer,
    sessions,
    clients: orchestrators,
    poolReject,
    project,
    vitest,
    listen: () =>
      new Promise<number>((resolve) => {
        httpServer.listen(0, '127.0.0.1', () => {
          resolve((httpServer.address() as { port: number }).port)
        })
      }),
  }
}

async function waitForDisconnect(clients: Map<string, any>, rpcId: string) {
  await new Promise<void>((resolve, reject) => {
    const start = Date.now()
    const check = () => {
      if (!clients.has(rpcId)) {
        resolve()
        return
      }
      if (Date.now() - start > 2000) {
        reject(new Error(`Timed out waiting for client ${rpcId} to disconnect`))
        return
      }
      setImmediate(check)
    }
    check()
  })
}

async function connectOrchestrator(
  ctx: ReturnType<typeof setupTestServer>,
  port: number,
  sessionId: string,
  rpcId: string,
) {
  ctx.sessions.sessionIds.add(sessionId)
  ctx.sessions.createSession(sessionId, ctx.project, { reject: ctx.poolReject }).catch(() => {})

  const ws = new WebSocket(
    `ws://127.0.0.1:${port}/__vitest_browser_api__?type=orchestrator&rpcId=${rpcId}&sessionId=${sessionId}&projectName=browser&token=test-token`,
  )
  await new Promise<void>((resolve) => ws.addEventListener('open', () => resolve(), { once: true }))

  await vi.waitFor(() => {
    expect(ctx.clients.has(rpcId)).toBe(true)
  })
  const session = ctx.sessions.getSession(sessionId)!
  session.connected()
  session.ready()
  const rpc = ctx.clients.get(rpcId)!
  const pendingRpc = rpc.createTesters({ files: [], providedContext: '{}' })
  return { ws, session, pendingRpc }
}

describe('browser orchestrator disconnect vs crash attribution', () => {
  const servers: Array<ReturnType<typeof createServer>> = []

  afterEach(async () => {
    vi.useRealTimers()
    await Promise.all(
      servers.splice(0).map(
        (s) =>
          new Promise<void>((resolve) => {
            s.close(() => resolve())
          }),
      ),
    )
  })

  it('attributes failure to crash error when page.on("crash") arrives shortly after socket close', async () => {
    const ctx = setupTestServer()
    servers.push(ctx.httpServer)
    const port = await ctx.listen()

    const { ws, pendingRpc } = await connectOrchestrator(ctx, port, 's1', 'r1')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    ws.close()
    await waitForDisconnect(ctx.clients, 'r1')

    const session = ctx.sessions.getSession('s1')
    expect(session).toBeDefined()
    const crashError = new BrowserConnectionError('The chromium page crashed while running tests.')
    session!.fail(crashError)

    await expect(pendingRpc).rejects.toThrow('The chromium page crashed while running tests.')
    expect(ctx.poolReject).toHaveBeenCalledTimes(1)
    expect(ctx.poolReject).toHaveBeenCalledWith(crashError)
    expect(ctx.sessions.getSession('s1')).toBeUndefined()
  })

  it('falls back to generic BrowserConnectionError when no crash occurs within the grace window', async () => {
    const ctx = setupTestServer()
    servers.push(ctx.httpServer)
    const port = await ctx.listen()

    const { ws, pendingRpc } = await connectOrchestrator(ctx, port, 's2', 'r2')
    const expectation = expect(pendingRpc).rejects.toThrow(
      '[vitest] Browser connection was closed while running tests. Was the page closed unexpectedly?',
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    ws.close()
    await waitForDisconnect(ctx.clients, 'r2')

    expect(ctx.sessions.getSession('s2')).toBeDefined()

    await vi.advanceTimersByTimeAsync(50)

    await expectation
    expect(ctx.sessions.getSession('s2')).toBeUndefined()
  })

  it('does not wait for the grace window when the run is already cancelling', async () => {
    const ctx = setupTestServer({ isCancelling: true })
    servers.push(ctx.httpServer)
    const port = await ctx.listen()

    const { ws, pendingRpc } = await connectOrchestrator(ctx, port, 's3', 'r3')
    const expectation = expect(pendingRpc).rejects.toThrow(
      '[vitest] Browser connection was closed while running tests. Was the page closed unexpectedly?',
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    ws.close()
    await waitForDisconnect(ctx.clients, 'r3')

    await expectation
    expect(ctx.sessions.getSession('s3')).toBeUndefined()
  })
})
