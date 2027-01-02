import type { PlaywrightProviderOptions } from '@vitest/browser-playwright'
import type { AddressInfo } from 'node:net'
import type { Plugin } from 'vite'
import type { BrowserInstanceOption, TestUserConfig } from 'vitest/node'
import { createServer } from 'node:http'
import { playwright } from '@vitest/browser-playwright'
import { join } from 'pathe'
import { describe, expect, onTestFinished, test } from 'vitest'
import { createVitest } from 'vitest/node'
import { createFile, useTmpFS } from '../../test-utils'
import { instances, provider, runInlineBrowserTests } from './utils'

function countDownloads() {
  const downloads: string[] = []
  const plugin: Plugin = {
    name: 'count-downloads',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url && new URL(req.url, 'http://localhost').pathname === '/shared.ts') {
          downloads.push(req.url)
        }
        if (req.url === '/worker.js') {
          res.setHeader('Content-Type', 'application/javascript')
          res.end('')
          return
        }
        next()
      })
    },
  }
  return { plugin, downloads }
}

async function runInOrder(
  browser: BrowserInstanceOption['browser'],
  files: { a: string; b: string },
  {
    a = {},
    b = {},
    browser: browserOptions,
  }: {
    a?: PlaywrightProviderOptions
    b?: PlaywrightProviderOptions
    browser?: Partial<TestUserConfig['browser']>
  } = {},
) {
  const { plugin, downloads } = countDownloads()
  const result = await runInlineBrowserTests(
    {
      'shared.ts': `export const value = 'original'`,
      'a.test.ts': files.a,
      'b.test.ts': files.b,
    },
    {
      // the second instance starts when the first one is closed
      maxWorkers: 1,
      browser: {
        ...browserOptions,
        instances: [
          {
            browser,
            name: 'a',
            include: ['a.test.ts'],
            provider: playwright({ reuseInstanceContext: true, ...a }),
          },
          {
            browser,
            name: 'b',
            include: ['b.test.ts'],
            provider: playwright({ reuseInstanceContext: true, ...b }),
          },
        ],
      },
      $viteConfig: { plugins: [plugin] },
    },
  )
  return { ...result, downloads }
}

const importsOriginal = `
  import { expect, test } from 'vitest'
  import { value } from './shared'
  test('imports the original', () => {
    expect(value).toBe('original')
  })
`

const storageWriter = `
  import { expect, test } from 'vitest'
  import { value } from './shared'
  test('fills the storage', async () => {
    expect(value).toBe('original')
    localStorage.setItem('key', 'a')
    sessionStorage.setItem('key', 'a')
    document.cookie = 'key=a'
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('a')
      request.onsuccess = resolve
      request.onerror = reject
    })
  })
`

const storageReader = `
  import { expect, test } from 'vitest'
  import { value } from './shared'
  test('has empty storage', async () => {
    expect(value).toBe('original')
    expect(localStorage.getItem('key')).toBe(null)
    expect(sessionStorage.getItem('key')).toBe(null)
    expect(document.cookie).toBe('')
    expect(await indexedDB.databases()).toEqual([])
  })
`

describe.runIf(provider.name === 'playwright')('reuseInstanceContext', () => {
  describe.for(instances)('$browser', ({ browser }) => {
    test('the next instance does not see the storage of the previous one', async () => {
      const { stderr, downloads, exitCode } = await runInOrder(browser, {
        a: storageWriter,
        b: storageReader,
      })
      expect(stderr).toReportNoErrors()
      expect(exitCode).toBe(0)
      // Firefox loses the HTTP cache together with the storage, WebKit when the page closes
      expect(downloads).toHaveLength(browser === 'chromium' ? 1 : 2)
    })

    test('intercepted mocks do not apply to the next instance', async () => {
      const { stderr, exitCode } = await runInOrder(
        browser,
        {
          a: `
            import { expect, test, vi } from 'vitest'
            import { value } from './shared'
            vi.mock('./shared', () => ({ value: 'mocked' }))
            test('imports the mock', () => {
              expect(value).toBe('mocked')
            })
          `,
          b: importsOriginal,
        },
        { browser: { importMapMocks: false } },
      )
      expect(stderr).toReportNoErrors()
      expect(exitCode).toBe(0)
    })

    test('the next instance does not see workers, caches and permissions', async () => {
      const { stderr, exitCode } = await runInOrder(
        browser,
        {
          a: `
            import { test } from 'vitest'
            import { commands } from 'vitest/browser'
            test('changes the browser state', async () => {
              await caches.open('a')
              await navigator.serviceWorker.register('/worker.js')
              await commands.grantGeolocation()
            })
          `,
          b: `
            import { expect, test } from 'vitest'
            test('has the initial browser state', async () => {
              expect(await caches.keys()).toEqual([])
              expect(await navigator.serviceWorker.getRegistrations()).toEqual([])
              const { state } = await navigator.permissions.query({ name: 'geolocation' })
              expect(state).not.toBe('granted')
            })
          `,
        },
        {
          browser: {
            commands: {
              grantGeolocation: ({ context }) => context.grantPermissions(['geolocation']),
            },
          },
        },
      )
      expect(stderr).toReportNoErrors()
      expect(exitCode).toBe(0)
    })

    test('diskCache does not share the storage', async () => {
      const options = { diskCache: true, reuseInstanceContext: undefined }
      const { stderr, downloads, exitCode } = await runInOrder(
        browser,
        { a: storageWriter, b: storageReader },
        { a: options, b: options },
      )
      expect(stderr).toReportNoErrors()
      expect(exitCode).toBe(0)
      if (browser === 'chromium') {
        expect(downloads).toHaveLength(1)
      }
    })
  })

  test('diskCache uses a new profile for every instance if contexts are not reused', async () => {
    const options = { diskCache: true, reuseInstanceContext: false }
    const { stderr, downloads, exitCode } = await runInOrder(
      instances[0].browser,
      { a: storageWriter, b: storageReader },
      { a: options, b: options },
    )
    expect(stderr).toReportNoErrors()
    expect(exitCode).toBe(0)
    expect(downloads).toHaveLength(2)
  })

  test('diskCache cannot be used with options that define the profile or the browser', () => {
    expect(() =>
      playwright({ diskCache: true, persistentContext: true }),
    ).toThrowErrorMatchingInlineSnapshot(
      `[Error: The playwright provider does not support "diskCache" together with "persistentContext".]`,
    )
    expect(() =>
      playwright({ diskCache: true, connectOptions: { wsEndpoint: 'ws://localhost' } }),
    ).toThrowErrorMatchingInlineSnapshot(
      `[Error: The playwright provider does not support "diskCache" together with "connectOptions".]`,
    )
  })

  test('a context that recorded a trace is not reused', async () => {
    const { stderr, downloads, exitCode } = await runInOrder(
      instances[0].browser,
      { a: importsOriginal, b: importsOriginal },
      { browser: { trace: 'on' } },
    )
    expect(stderr).toReportNoErrors()
    expect(exitCode).toBe(0)
    expect(downloads).toHaveLength(2)
  })

  test('a context that loaded another origin is not reused', async () => {
    const server = createServer((_, res) => {
      res.setHeader('Content-Type', 'text/html')
      res.end('<!doctype html>')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(() => void server.close())
    const { port } = server.address() as AddressInfo

    const { stderr, downloads, exitCode } = await runInOrder(instances[0].browser, {
      a: `
        import { test } from 'vitest'
        import './shared'
        test('loads an iframe', async () => {
          const iframe = document.createElement('iframe')
          iframe.src = 'http://127.0.0.1:${port}/'
          await new Promise((resolve) => {
            iframe.onload = resolve
            document.body.append(iframe)
          })
        })
      `,
      b: importsOriginal,
    })
    expect(stderr).toReportNoErrors()
    expect(exitCode).toBe(0)
    expect(downloads).toHaveLength(2)
  })

  test('instances with different context options do not share a context', async () => {
    const { stderr, downloads, exitCode } = await runInOrder(
      instances[0].browser,
      {
        a: importsOriginal,
        b: `
          import { expect, test } from 'vitest'
          import './shared'
          test('uses its own locale', () => {
            expect(navigator.language).toBe('de-DE')
          })
        `,
      },
      { b: { contextOptions: { locale: 'de-DE' } } },
    )
    expect(stderr).toReportNoErrors()
    expect(exitCode).toBe(0)
    expect(downloads).toHaveLength(2)
  })

  test('an invalidated module is read again on the next run', async () => {
    const logsValue = `
      import { test } from 'vitest'
      import { value } from './value'
      test('logs the value', () => {
        console.log(value)
      })
    `
    const { root } = useTmpFS({
      'value.ts': `export const value = 'before'`,
      'a.test.ts': logsValue,
      'b.test.ts': logsValue,
    })
    const values: string[] = []
    const vitest = await createVitest('test', {
      root,
      watch: false,
      maxWorkers: 1,
      reporters: [
        {
          onUserConsoleLog(log) {
            values.push(log.content.trim())
          },
        },
      ],
      browser: {
        enabled: true,
        headless: true,
        provider: playwright({ reuseInstanceContext: true }),
        instances: ['a', 'b'].map((name) => ({
          browser: instances[0].browser,
          name,
          include: [`${name}.test.ts`],
        })),
      },
    })
    onTestFinished(() => vitest.close())

    await vitest.start()
    createFile(join(root, 'value.ts'), `export const value = 'after'`)
    vitest.invalidateFile(join(root, 'value.ts'))
    await vitest.rerunFiles()

    expect(values).toEqual(['before', 'before', 'after', 'after'])
  })
})
