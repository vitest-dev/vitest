import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PlaywrightBrowserProvider } from '../../../packages/browser-playwright/src/playwright'

interface FakeFrame {
  name: () => string
  isDetached: () => boolean
}

function createFakeFrame(name: string, detached = false): FakeFrame {
  return {
    name: () => name,
    isDetached: () => detached,
  }
}

function createFakePage(
  options: {
    frames?: FakeFrame[]
    namedFrame?: FakeFrame | null
  } = {},
) {
  const emitter = new EventEmitter()
  const frames = options.frames ?? []
  const page = Object.assign(emitter, {
    frames: () => frames,
    frame: (name: string) => (name === 'vitest-iframe' ? (options.namedFrame ?? null) : null),
    frameLocator: () => ({}),
  })
  return page
}

function createProviderWithPage(sessionId: string, page: ReturnType<typeof createFakePage>) {
  const provider = Object.create(PlaywrightBrowserProvider.prototype) as PlaywrightBrowserProvider
  ;(provider as any).pages = new Map([[sessionId, page]])
  ;(provider as any).contexts = new Map([[sessionId, {}]])
  return provider
}

afterEach(() => {
  vi.useRealTimers()
})

describe('PlaywrightBrowserProvider.getCommandsContext().frame()', () => {
  it('prefers the latest non-detached vitest-iframe over a stale frame', async () => {
    const staleFrame = createFakeFrame('vitest-iframe', false)
    const latestFrame = createFakeFrame('vitest-iframe', false)
    const page = createFakePage({
      frames: [staleFrame, latestFrame],
      namedFrame: staleFrame,
    })
    const provider = createProviderWithPage('session-1', page)

    const result = await provider.getCommandsContext('session-1').frame()
    expect(result).toBe(latestFrame)
  })

  it('skips a detached page.frame() result until a replacement arrives', async () => {
    const detachedFrame = createFakeFrame('vitest-iframe', true)
    const replacementFrame = createFakeFrame('vitest-iframe', false)
    const page = createFakePage({
      frames: [detachedFrame],
      namedFrame: detachedFrame,
    })
    const provider = createProviderWithPage('session-2', page)

    const framePromise = provider.getCommandsContext('session-2').frame()
    expect(page.listenerCount('frameattached')).toBe(1)
    expect(page.listenerCount('framenavigated')).toBe(1)

    page.emit('frameattached', replacementFrame)
    const result = await framePromise
    expect(result).toBe(replacementFrame)
    expect(page.listenerCount('frameattached')).toBe(0)
    expect(page.listenerCount('framenavigated')).toBe(0)
  })

  it('resolves an unnamed attached frame when framenavigated gives it the name', async () => {
    let frameName = ''
    const attachedFrame: FakeFrame = {
      name: () => frameName,
      isDetached: () => false,
    }
    const page = createFakePage({
      frames: [attachedFrame],
      namedFrame: null,
    })
    const provider = createProviderWithPage('session-3', page)

    const framePromise = provider.getCommandsContext('session-3').frame()
    page.emit('frameattached', attachedFrame)

    frameName = 'vitest-iframe'
    page.emit('framenavigated', attachedFrame)

    const result = await framePromise
    expect(result).toBe(attachedFrame)
    expect(page.listenerCount('frameattached')).toBe(0)
    expect(page.listenerCount('framenavigated')).toBe(0)
  })

  it('ignores unrelated and detached frame events', async () => {
    const unrelatedFrame = createFakeFrame('other-iframe', false)
    const detachedVitestFrame = createFakeFrame('vitest-iframe', true)
    const validFrame = createFakeFrame('vitest-iframe', false)
    const page = createFakePage()
    const provider = createProviderWithPage('session-4', page)

    const framePromise = provider.getCommandsContext('session-4').frame()
    page.emit('frameattached', unrelatedFrame)
    page.emit('framenavigated', unrelatedFrame)
    page.emit('frameattached', detachedVitestFrame)
    page.emit('framenavigated', detachedVitestFrame)

    expect(page.listenerCount('frameattached')).toBe(1)
    expect(page.listenerCount('framenavigated')).toBe(1)

    page.emit('framenavigated', validFrame)
    const result = await framePromise
    expect(result).toBe(validFrame)
    expect(page.listenerCount('frameattached')).toBe(0)
    expect(page.listenerCount('framenavigated')).toBe(0)
  })

  it('rejects on timeout and cleans up both listeners', async () => {
    vi.useFakeTimers()
    const page = createFakePage()
    const provider = createProviderWithPage('session-5', page)

    const framePromise = provider.getCommandsContext('session-5').frame()
    expect(page.listenerCount('frameattached')).toBe(1)
    expect(page.listenerCount('framenavigated')).toBe(1)

    const assertion = expect(framePromise).rejects.toThrow(
      'Cannot find "vitest-iframe" on the page. This is a bug in Vitest, please report it.',
    )
    await vi.advanceTimersByTimeAsync(1000)
    await assertion

    expect(page.listenerCount('frameattached')).toBe(0)
    expect(page.listenerCount('framenavigated')).toBe(0)
  })
})
