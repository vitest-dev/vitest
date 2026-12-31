import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { runInlineTests } from '#test-utils'

test.for(['forks', 'threads', 'vmForks', 'vmThreads'])(
  'jsdom runs from one file (%s)',
  async (pool) => {
    const { ctx, stderr, testTree } = await runInlineTests(
      {
        'basic.test.ts': /* ts */ `
          import { expect, test } from 'vitest'

          test('styles', () => {
            document.body.innerHTML = '<style>p { color: red }</style><p></p>'
            expect(getComputedStyle(document.querySelector('p')).color).toBe('rgb(255, 0, 0)')
          })

          test('a synchronous request starts the worker of jsdom', () => {
            const request = new XMLHttpRequest()
            request.open('GET', 'data:text/plain,hello', false)
            request.send()
            expect(request.responseText).toBe('hello')
          })

          test('Vitest reads the blobs of the same jsdom', async () => {
            const url = URL.createObjectURL(new Blob(['hello']))
            expect(await (await fetch(url)).text()).toBe('hello')
          })

          test('the variable is not visible', () => {
            expect(process.env.VITEST_INTERNAL_JSDOM_BUNDLE).toBeUndefined()
          })
        `,
      },
      {
        $viteConfig: { cacheDir: `node_modules/.vite-${pool}` },
        environment: 'jsdom',
        pool,
        experimental: { prebundleEnvironment: true },
      },
    )
    expect(stderr).toBe('')
    expect(testTree()).toEqual({
      'basic.test.ts': {
        styles: 'passed',
        'a synchronous request starts the worker of jsdom': 'passed',
        'Vitest reads the blobs of the same jsdom': 'passed',
        'the variable is not visible': 'passed',
      },
    })
    const files = readdirSync(join(ctx!.projects[0].vite.config.cacheDir, 'vitest-environments'))
    expect(files.map((file) => file.replace(/-\w+\./, '.')).sort()).toEqual([
      'jsdom.json',
      'jsdom.mjs',
    ])
  },
)
