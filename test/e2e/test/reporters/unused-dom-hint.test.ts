import type { RunVitestConfig } from '../../../test-utils'
import { stripVTControlCharacters } from 'node:util'
import { expect, test } from 'vitest'
import { runInlineTests, runVitestCli, useTmpFS } from '../../../test-utils'

function makeMixedFiles() {
  const files: Record<string, string> = {
    'setup.js': `
      import { afterEach, beforeAll } from 'vitest'
      // Setup-level DOM initialization and cleanup hooks must not mark DOM-free files as DOM-used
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
      // Simulate @vue/runtime-dom feature detection at module import time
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

  // 10 DOM-free files using Node-shared globals, fake timers, and importing fake-ui-lib without mounting
  for (let i = 1; i <= 10; i++) {
    files[`pure-${i}.test.js`] = `
      import { expect, test, vi } from 'vitest'
      import { hasContainer } from 'fake-ui-lib'

      test('uses Node-shared globals and fake timers without DOM (${i})', () => {
        vi.useFakeTimers()
        const url = new URL('https://example.com/?i=${i}')
        const bytes = new TextEncoder().encode(url.searchParams.get('i'))
        const ac = new AbortController()
        const target = new EventTarget()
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

  // 2 files that genuinely use the DOM
  files['dom-1.test.js'] = `
    import { expect, test } from 'vitest'
    import { mountBox } from 'fake-ui-lib'

    test('mounts an element into document.body', () => {
      const el = mountBox('hello')
      expect(document.body.textContent).toBe('hello')
      expect(el.tagName).toBe('DIV')
    })
  `
  files['dom-2.test.js'] = `
    import { expect, test } from 'vitest'

    test('uses localStorage', () => {
      localStorage.setItem('k', 'v')
      expect(localStorage.getItem('k')).toBe('v')
    })
  `

  return files
}

function makeAllDomFreeFiles(count = 12) {
  const files: Record<string, string> = {}
  for (let i = 1; i <= count; i++) {
    files[`pure-${i}.test.js`] = `
      import { expect, test } from 'vitest'
      test('pure math ${i}', () => {
        expect(${i} + 1).toBe(${i + 1})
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

test('reports exact count of DOM-free files alongside vmThreads when pool is default', async () => {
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
    "Environment  jsdom was created 12 times · <time> total, <pct>% of tracked time
                 10 of 12 test files did not use the DOM — ~<time> faster with environment: 'node'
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
    "Environment  jsdom was created 12 times · <time> total, <pct>% of tracked time
                 10 of 12 test files did not use the DOM — ~<time> faster with environment: 'node'
                 learn more: https://vitest.dev/guide/improving-performance#test-environments"
  `)
}, 60_000)

test('suggests only environment: node when no files used the DOM at all', async () => {
  const { stdout, stderr, exitCode } = await runDomSuite(makeAllDomFreeFiles())

  expect(stderr).toBe('')
  expect(exitCode).toBe(0)
  expect(getEnvironmentHint(stdout)).toMatchInlineSnapshot(`
    "Environment  jsdom was created 12 times · <time> total, <pct>% of tracked time
                 no test files used the DOM — ~<time> faster with environment: 'node'
                 learn more: https://vitest.dev/guide/improving-performance#test-environments"
  `)
}, 60_000)

test('does not classify files as DOM-free when -t filters tests', async () => {
  const { stdout, stderr, exitCode } = await runDomSuite(makeMixedFiles(), {
    setupFiles: ['./setup.js'],
    server: { deps: { inline: ['fake-ui-lib'] } },
    testNamePattern: 'Node-shared',
  })

  expect(stderr).toBe('')
  expect(exitCode).toBe(0)
  expect(getEnvironmentHint(stdout)).toBe(null)
}, 60_000)

test('works with happy-dom and excludes files already overridden to node via docblock', async () => {
  const files = makeAllDomFreeFiles(20)
  files['already-node-1.test.js'] = `// @vitest-environment node\n${files['pure-1.test.js']}`
  files['already-node-2.test.js'] = `// @vitest-environment node\n${files['pure-2.test.js']}`
  delete files['pure-1.test.js']
  delete files['pure-2.test.js']

  const { stdout, stderr, exitCode } = await runDomSuite(files, {
    environment: 'happy-dom',
  })

  expect(stderr).toBe('')
  expect(exitCode).toBe(0)
  expect(getEnvironmentHint(stdout)).toMatchInlineSnapshot(`
    "Environment  happy-dom was created 20 times · <time> total, <pct>% of tracked time
                 18 of 20 test files did not use the DOM — ~<time> faster with environment: 'node'
                 learn more: https://vitest.dev/guide/improving-performance#test-environments"
  `)
}, 60_000)
