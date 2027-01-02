import type { BrowserContext, BrowserContextOptions, LaunchOptions, Page } from 'playwright'
import type { Vitest } from 'vitest/node'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'

type BrowserName = 'chromium' | 'firefox' | 'webkit'

const CONTEXT_RESET_TIMEOUT = 5_000

interface IdleContext {
  // empty if the context could not be reset
  context: Promise<BrowserContext | undefined>
  optionsJson: string
  cacheVersion: number
}

// contexts of finished instances by the browser or Vitest that closes them
const idleContexts = new WeakMap<object, Set<IdleContext>>()

export function addIdleContext(owner: object, entry: IdleContext): void {
  const idle = idleContexts.get(owner) ?? new Set()
  idle.add(entry)
  idleContexts.set(owner, idle)
}

export async function takeIdleContext(
  owner: object,
  optionsJson: string,
  cacheVersion: number,
): Promise<BrowserContext | undefined> {
  const idle = idleContexts.get(owner) ?? new Set()
  for (const entry of idle) {
    if (entry.cacheVersion !== cacheVersion) {
      idle.delete(entry)
      void entry.context.then((context) => context?.close()).catch(() => {})
    } else if (entry.optionsJson === optionsJson) {
      idle.delete(entry)
      const context = await entry.context
      if (context) {
        return context
      }
    }
  }
}

// contexts with their own browser process and a temporary profile
const diskContexts = new WeakMap<Vitest, Set<BrowserContext>>()

export async function launchDiskContext(
  vitest: Vitest,
  browserName: BrowserName,
  options: LaunchOptions & BrowserContextOptions,
): Promise<BrowserContext> {
  let contexts = diskContexts.get(vitest)
  if (!contexts) {
    const created = new Set<BrowserContext>()
    contexts = created
    diskContexts.set(vitest, created)
    vitest.onClose(async () => {
      await Promise.all(Array.from(created, (context) => context.close()))
    })
  }
  const playwright = await import('playwright')
  const userDataDir = await mkdtemp(join(tmpdir(), 'vitest-playwright-'))
  const removeProfile = () =>
    rm(userDataDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  try {
    const context = await playwright[browserName].launchPersistentContext(userDataDir, options)
    contexts.add(context)
    const close = context.close.bind(context)
    context.close = async (options) => {
      contexts.delete(context)
      await close(options)
      await removeProfile()
    }
    return context
  } catch (error) {
    await removeProfile()
    throw error
  }
}

function withTimeout<T>(promise: Promise<T>, timeout: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${timeout}ms.`)), timeout)
    }),
  ])
}

// contexts that loaded a page of another origin, its storage is not cleared
const foreignContexts = new WeakSet<BrowserContext>()
const trackedContexts = new WeakSet<BrowserContext>()

export function trackOrigins(context: BrowserContext, serverOrigin: string): void {
  if (trackedContexts.has(context)) {
    return
  }
  trackedContexts.add(context)
  context.on('page', (page) => {
    page.on('framenavigated', (frame) => {
      const url = frame.url()
      if (/^https?:/.test(url) && new URL(url).origin !== serverOrigin) {
        foreignContexts.add(context)
      }
    })
  })
}

export function resetContext(
  context: BrowserContext,
  page: Page,
  options: BrowserContextOptions,
  browserName: BrowserName,
): Promise<boolean> {
  return withTimeout(clearContext(context, page, options, browserName), CONTEXT_RESET_TIMEOUT)
}

async function clearContext(
  context: BrowserContext,
  page: Page,
  options: BrowserContextOptions,
  browserName: BrowserName,
): Promise<boolean> {
  if (foreignContexts.has(context)) {
    return false
  }
  const origin = new URL(page.url()).origin
  // a persistent context needs its initial page to stay open
  const pages = context
    .pages()
    .filter((current) => current !== page && current.url() !== 'about:blank')
  if (browserName === 'chromium' && !options.storageState) {
    await Promise.all(pages.map((page) => page.close()))
    // the page cannot write to the storage after it is cleared
    await page.goto('about:blank')
    const cdp = await context.newCDPSession(page)
    // unlike `setStorageState`, it keeps the HTTP cache of a persistent context
    await cdp.send('Storage.clearDataForOrigin', {
      origin,
      storageTypes: 'local_storage,indexeddb,service_workers,cache_storage,file_systems',
    })
    await context.clearCookies()
    await page.close()
  } else {
    // older Playwright versions don't have it
    if (!context.setStorageState) {
      return false
    }
    const hasWorkerState = await page.evaluate(async () => {
      const workers = await navigator.serviceWorker?.getRegistrations()
      const caches = await globalThis.caches?.keys()
      return !!workers?.length || !!caches?.length
    })
    // Playwright cannot clear these
    if (hasWorkerState) {
      return false
    }
    await Promise.all([page, ...pages].map((page) => page.close()))
    await context.setStorageState(options.storageState ?? { cookies: [], origins: [] })
  }
  await context.unrouteAll()
  await context.clearPermissions()
  if (options.permissions) {
    await context.grantPermissions(options.permissions)
  }
  return !foreignContexts.has(context)
}
