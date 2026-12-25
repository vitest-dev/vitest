import type { RunVitestConfig } from '../../../test-utils'
import { stripVTControlCharacters } from 'node:util'
import { expect, test } from 'vitest'
import { runInlineTests, runVitestCli, useTmpFS } from '../../../test-utils'

function makeMixedFiles(pureCount = 12) {
  const files: Record<string, string> = {
    'setup.js': `
      import { afterEach, beforeAll } from 'vitest'
      document.body.innerHTML = '<div id="root"></div>'
      beforeAll(() => {
        window.dispatchEvent(new Event('load'))
      })
      afterEach(() => {
        document.body.innerHTML = ''
      })
    `,
    'node_modules/fake-ui-lib/package.json': JSON.stringify({
      name: 'fake-ui-lib',
      type: 'module',
      main: './index.js',
    }),
    'node_modules/fake-ui-lib/index.js': `
      const container = typeof document !== 'undefined' ? document.createElement('template') : null
      export const hasContainer = Boolean(container)
      export function mountBox(label) {
        const el = document.createElement('div')
        el.textContent = label
        document.body.appendChild(el)
        return el
      }
    `,
  }

  for (let i = 1; i <= pureCount; i++) {
    files[`pure-${i}.test.js`] = `
      import { expect, test, vi } from 'vitest'
      import { hasContainer } from 'fake-ui-lib'

      test('uses Node-shared globals, matchers, snapshots, and fake timers without DOM (${i})', () => {
        vi.useFakeTimers()
        const url = new URL('https://example.com/?i=${i}')
        const bytes = new TextEncoder().encode(url.searchParams.get('i'))
        const ac = new AbortController()
        const target = new EventTarget()
        expect([1, 2, 3]).toContain(2)
        expect('vitest').toContain('test')
        expect({ ok: true, window: 60_000 }).toMatchInlineSnapshot(\`
          {
            "ok": true,
            "window": 60000,
          }
        \`)
        expect(bytes.length).toBeGreaterThan(0)
        expect(typeof crypto.randomUUID()).toBe('string')
        expect(typeof fetch).toBe('function')
        expect(typeof navigator.userAgent).toBe('string')
        expect(ac.signal.aborted).toBe(false)
        expect(target).toBeDefined()
        expect(typeof hasContainer).toBe('boolean')
        vi.useRealTimers()
      })
    `
  }

  files['dom-1.test.js'] = `
    import { expect, test, vi } from 'vitest'
    import { mountBox } from 'fake-ui-lib'

    test('mounts an element into document.body and preserves spy metadata', () => {
      const spy = vi.spyOn(document, 'createElement')
      expect(spy.getMockName()).toBe('createElement')
      expect(spy.length).toBe(1)
      const el = mountBox('hello')
      expect(document.body.textContent).toBe('hello')
      expect(el.tagName).toBe('DIV')
    })
  `
  files['dom-2.test.js'] = `
    import { expect, test, vi } from 'vitest'

    test('uses localStorage and preserves Storage spy metadata', () => {
      const spy = vi.spyOn(Storage.prototype, 'setItem')
      expect(spy.getMockName()).toBe('setItem')
      expect(spy.length).toBe(2)
      localStorage.setItem('k', 'v')
      expect(localStorage.getItem('k')).toBe('v')
      Object.defineProperty(Storage.prototype, 'clear', {
        value: Storage.prototype.clear,
        configurable: false,
      })
    })
  `

  return files
}

function makeAllDomFreeFiles(count = 14) {
  const files: Record<string, string> = {}
  for (let i = 1; i <= count; i++) {
    files[`pure-${i}.test.js`] = `
      import { expect, test } from 'vitest'
      test('pure math ${i}', () => {
        expect([${i}, ${i + 1}]).toContain(${i + 1})
      })
    `
  }
  return files
}

function getEnvironmentHint(rawStdout: string) {
  const stdout = stripVTControlCharacters(rawStdout)
  const lines = stdout.split('\n')
  const start = lines.findIndex((line) => line.includes('Environment  '))
  if (start === -1) {
    return null
  }
  const block: string[] = []
  for (let i = start; i < lines.length; i++) {
    if (i > start && !lines[i].startsWith('             ')) {
      break
    }
    block.push(lines[i])
  }
  return block
    .join('\n')
    .replace(/· \S+ total, \d+% of tracked time/, '· <time> total, <pct>% of tracked time')
    .replace(/~\S+ faster/, '~<time> faster')
}

function runDomSuite(structure: Record<string, string>, config?: RunVitestConfig) {
  return runInlineTests(structure, {
    environment: 'jsdom',
    maxWorkers: 2,
    experimental: { diagnostics: { environment: true } },
    ...config,
  })
}

test('reports exact count of DOM-free files alongside vmThreads and notes setupFiles DOM usage', async () => {
  const fs = useTmpFS({
    ...makeMixedFiles(),
    'vitest.config.js': `
      export default {
        test: {
          environment: 'jsdom',
          maxWorkers: 2,
          setupFiles: ['./setup.js'],
          server: { deps: { inline: ['fake-ui-lib'] } },
        },
      }
    `,
  })
  const { vitest, exitCode, waitForClose } = await runVitestCli(
    { nodeOptions: { cwd: fs.root } },
    'run',
  )
  await waitForClose()
  expect(exitCode).toBe(0)
  expect(getEnvironmentHint(vitest.stdout)).toMatchInlineSnapshot(`
    "Environment  jsdom was created 14 times · <time> total, <pct>% of tracked time
                 12 of 14 test files did not use the DOM — ~<time> faster with environment: 'node' (setupFiles used the DOM)
                 or create it once per worker with pool: 'vmThreads' (keeps per-file isolation) or isolate: false (shares it across files)
                 learn more: https://vitest.dev/guide/improving-performance#test-environments"
  `)

  const filtered = await runVitestCli({ nodeOptions: { cwd: fs.root } }, 'run', 'pure-')
  await filtered.waitForClose()
  expect(filtered.exitCode).toBe(0)
  expect(getEnvironmentHint(filtered.vitest.stdout)).toMatchInlineSnapshot(`
    "Environment  jsdom was created 12 times · <time> total, <pct>% of tracked time
                 12 of 12 test files did not use the DOM — ~<time> faster with environment: 'node' (setupFiles used the DOM)
                 or create it once per worker with pool: 'vmThreads' (keeps per-file isolation) or isolate: false (shares it across files)
                 learn more: https://vitest.dev/guide/improving-performance#test-environments"
  `)
}, 60_000)

test('still reports unused DOM files without vmThreads when pool is explicitly configured', async () => {
  const { stdout, stderr, exitCode } = await runDomSuite(makeMixedFiles(), {
    pool: 'forks',
    setupFiles: ['./setup.js'],
    server: { deps: { inline: ['fake-ui-lib'] } },
  })

  expect(stderr).toBe('')
  expect(exitCode).toBe(0)
  expect(getEnvironmentHint(stdout)).toMatchInlineSnapshot(`
    "Environment  jsdom was created 14 times · <time> total, <pct>% of tracked time
                 12 of 14 test files did not use the DOM — ~<time> faster with environment: 'node' (setupFiles used the DOM)
                 learn more: https://vitest.dev/guide/improving-performance#test-environments"
  `)
}, 60_000)

test('suggests only environment: node when no files used the DOM at all', async () => {
  const { stdout, stderr, exitCode } = await runDomSuite(makeAllDomFreeFiles())

  expect(stderr).toBe('')
  expect(exitCode).toBe(0)
  expect(getEnvironmentHint(stdout)).toMatchInlineSnapshot(`
    "Environment  jsdom was created 14 times · <time> total, <pct>% of tracked time
                 no test files used the DOM — ~<time> faster with environment: 'node'
                 learn more: https://vitest.dev/guide/improving-performance#test-environments"
  `)
}, 60_000)

test('does not classify files with skipped DOM tests as DOM-free', async () => {
  const files: Record<string, string> = {}
  for (let i = 1; i <= 14; i++) {
    files[`mixed-${i}.test.js`] = `
      import { expect, test } from 'vitest'
      test('pure branch', () => {
        expect(1 + 1).toBe(2)
      })
      test('dom branch', () => {
        expect(document.createElement('span').tagName).toBe('SPAN')
      })
    `
  }

  const { stdout, stderr, exitCode } = await runDomSuite(files, {
    pool: 'forks',
    testNamePattern: 'pure branch',
    experimental: { diagnostics: { environment: true, preParse: false } },
  })

  expect(stderr).toBe('')
  expect(exitCode).toBe(0)
  expect(getEnvironmentHint(stdout)).toBe(null)
}, 60_000)

test('works with happy-dom, tracks browser-only Navigator APIs, and excludes files overridden to node', async () => {
  const files = makeAllDomFreeFiles(26)
  files['already-node-1.test.js'] = `// @vitest-environment node\n${files['pure-1.test.js']}`
  files['already-node-2.test.js'] = `// @vitest-environment node\n${files['pure-2.test.js']}`
  delete files['pure-1.test.js']
  delete files['pure-2.test.js']
  files['dom-navigator.test.js'] = `
    import { expect, test, vi } from 'vitest'
    test('spies on browser-only navigator.clipboard while pure files read navigator.userAgent', async () => {
      vi.spyOn(navigator.clipboard, 'readText').mockResolvedValue('copied')
      expect(await navigator.clipboard.readText()).toBe('copied')
    })
  `

  const { stdout, stderr, exitCode } = await runDomSuite(files, {
    environment: 'happy-dom',
  })

  expect(stderr).toBe('')
  expect(exitCode).toBe(0)
  expect(getEnvironmentHint(stdout)).toMatchInlineSnapshot(`
    "Environment  happy-dom was created 25 times · <time> total, <pct>% of tracked time
                 24 of 25 test files did not use the DOM — ~<time> faster with environment: 'node'
                 learn more: https://vitest.dev/guide/improving-performance#test-environments"
  `)
}, 60_000)

test('does not install accessors or prototype wrappers when diagnostics are disabled or project uses node', async () => {
  const { stderr, exitCode } = await runInlineTests(
    {
      'descriptors.test.js': `
        import { expect, test } from 'vitest'
        test('window and jsdom stay plain data properties', () => {
          const winDesc = Object.getOwnPropertyDescriptor(globalThis, 'window')
          const jsdomDesc = Object.getOwnPropertyDescriptor(globalThis, 'jsdom')
          expect(winDesc?.value).toBe(globalThis)
          expect(winDesc?.get).toBeUndefined()
          expect(jsdomDesc?.get).toBeUndefined()
          expect(Document.prototype.createElement.name).toBe('createElement')
          expect(Document.prototype.createElement.length).toBe(1)
        })
      `,
    },
    {
      environment: 'jsdom',
      experimental: { diagnostics: false },
    },
  )

  expect(stderr).toBe('')
  expect(exitCode).toBe(0)

  const nodeOverride = await runInlineTests(
    {
      'dom-override.test.js': `
        // @vitest-environment jsdom
        import { expect, test } from 'vitest'
        test('docblock jsdom in a node project stays uninstrumented', () => {
          expect(Object.getOwnPropertyDescriptor(globalThis, 'window')?.get).toBeUndefined()
        })
      `,
    },
    {
      environment: 'node',
      experimental: { diagnostics: { environment: true } },
    },
  )

  expect(nodeOverride.stderr).toBe('')
  expect(nodeOverride.exitCode).toBe(0)
})
