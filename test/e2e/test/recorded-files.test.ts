import type { Vitest } from 'vitest/node'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'pathe'
import { describe, expect, test } from 'vitest'
import { runInlineTests, runVitest, useFS, useTmpFS } from '../../test-utils'

type RecordOptions = boolean | { fs?: boolean; childProcess?: boolean; workerThreads?: boolean }

const onlyModules = { fs: false, childProcess: false, workerThreads: false }

const record = (recordDependencies: RecordOptions) => ({
  cache: true,
  experimental: { recordDependencies },
})

const plain = `
  import { test } from 'vitest'
  test('plain', () => {})
`

// the recorded files of every test file, without the files outside of the root
function readRecords(ctx: Vitest | undefined) {
  const path = resolve(ctx!.viteConfig.cacheDir, 'dependencies.json')
  const { modules, files } = JSON.parse(readFileSync(path, 'utf-8')).projects['']
  const result: Record<string, string[]> = {}
  for (const file in files) {
    const { deps, anyFile } = files[file]
    result[file] = deps
      .map((index: number) => modules[index])
      .filter((name: string) => !name.startsWith('../'))
      .sort()
    if (anyFile) {
      result[file].push('<any file>')
    }
  }
  return result
}

const ran = (result: { testTree: () => object }) => Object.keys(result.testTree()).sort()

describe('recordDependency', () => {
  test('selects the tests that recorded a changed file or directory', async () => {
    const config = record(onlyModules)
    const { ctx, fs, stderr } = await runInlineTests(
      {
        'fixtures/data.json': '{}',
        'fixtures/url.txt': '',
        'fixtures/list/a.txt': '',
        'fixtures/c#/data.txt': '',
        'helper.js': `
          import { recordDependency } from 'vitest'
          export const load = (name) => recordDependency(import.meta.dirname + '/fixtures/' + name)
        `,
        'file.test.js': `
          import { test } from 'vitest'
          import { load } from './helper.js'
          test('file', () => {
            load('data.json')
            load('c#/data.txt')
            load('missing.json')
          })
        `,
        'url.test.js': `
          import { recordDependency, test } from 'vitest'
          recordDependency(new URL('./fixtures/url.txt', import.meta.url))
          test('url', () => {})
        `,
        'directory.test.js': `
          import { recordDependency, test } from 'vitest'
          test('directory', () => recordDependency(import.meta.dirname + '/fixtures/list'))
        `,
        'plain.test.js': plain,
      },
      config,
    )
    expect(stderr).toBe('')
    expect(readRecords(ctx)).toMatchInlineSnapshot(`
      {
        "directory.test.js": [
          "directory.test.js",
          "fixtures/list",
        ],
        "file.test.js": [
          "file.test.js",
          "fixtures/c#/data.txt",
          "fixtures/data.json",
          "helper.js",
        ],
        "plain.test.js": [
          "plain.test.js",
        ],
        "url.test.js": [
          "fixtures/url.txt",
          "url.test.js",
        ],
      }
    `)

    const related = async (file: string) => {
      const result = await runVitest({ root: fs.root, ...config, related: [file] })
      expect(result.stderr).toBe('')
      return ran(result)
    }
    expect(await related('fixtures/data.json')).toEqual(['file.test.js'])
    expect(await related('fixtures/url.txt')).toEqual(['url.test.js'])
    fs.createFile('fixtures/list/b.txt', '')
    expect(await related('fixtures/list/b.txt')).toEqual(['directory.test.js'])
  })

  test('applies to every test file when it is called in a setup file', async () => {
    const { ctx, stderr } = await runInlineTests(
      {
        'setup.js': `
          import { recordDependency } from 'vitest'
          recordDependency(import.meta.dirname + '/data.txt')
        `,
        'data.txt': '',
        'a.test.js': plain,
        'b.test.js': plain,
      },
      { ...record(onlyModules), setupFiles: ['./setup.js'] },
    )
    expect(stderr).toBe('')
    expect(readRecords(ctx)).toMatchInlineSnapshot(`
      {
        "a.test.js": [
          "a.test.js",
          "data.txt",
          "setup.js",
        ],
        "b.test.js": [
          "b.test.js",
          "data.txt",
          "setup.js",
        ],
      }
    `)
  })

  test('does nothing when dependencies are not recorded', async () => {
    const { stderr, testTree } = await runInlineTests({
      'a.test.js': `
        import { recordDependency, test } from 'vitest'
        test('a', () => recordDependency('./data.txt'))
      `,
    })
    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "a.test.js": {
          "a": "passed",
        },
      }
    `)
  })
})

describe('recordDependencies.fs', () => {
  test.for(['forks', 'threads', 'vmThreads', 'vmForks'])(
    'records files and directories that tests read (%s)',
    async (pool) => {
      const config = { ...record({ fs: true }), pool }
      const { ctx, stderr } = await runInlineTests(
        {
          'fixtures/named.txt': '',
          'fixtures/default.txt': '',
          'fixtures/promise.txt': '',
          'fixtures/callback.txt': '',
          'fixtures/stream.txt': '',
          'fixtures/required.txt': '',
          'fixtures/stat.txt': '',
          'fixtures/unused.txt': '',
          'fixtures/deep/nested/file.txt': '',
          'read.test.js': `
            import fs, { existsSync, readFileSync, statSync } from 'node:fs'
            import { readFile } from 'node:fs/promises'
            import { createRequire } from 'node:module'
            import { text } from 'node:stream/consumers'
            import { promisify } from 'node:util'
            import { test } from 'vitest'
            const dir = import.meta.dirname + '/fixtures/'
            test('read', async () => {
              readFileSync(new URL('./fixtures/named.txt', import.meta.url))
              fs.readFileSync(Buffer.from(dir + 'default.txt'))
              await readFile(dir + 'promise.txt')
              await promisify(fs.readFile)(dir + 'callback.txt')
              await text(fs.createReadStream(dir + 'stream.txt'))
              createRequire(import.meta.url)('fs').readFileSync(dir + 'required.txt')
              statSync(dir + 'stat.txt')
              existsSync(dir)
              existsSync(dir + 'missing.txt')
            })
          `,
          'list.test.js': `
            import { readdirSync } from 'node:fs'
            import { test } from 'vitest'
            test('list', () => {
              readdirSync(import.meta.dirname + '/fixtures/deep', { recursive: true })
            })
          `,
          'plain.test.js': plain,
        },
        config,
      )
      expect(stderr).toBe('')
      expect(readRecords(ctx)).toEqual({
        'list.test.js': ['fixtures/deep', 'fixtures/deep/nested', 'list.test.js'],
        'plain.test.js': ['plain.test.js'],
        'read.test.js': [
          'fixtures/callback.txt',
          'fixtures/default.txt',
          'fixtures/named.txt',
          'fixtures/promise.txt',
          'fixtures/required.txt',
          'fixtures/stat.txt',
          'fixtures/stream.txt',
          'read.test.js',
        ],
      })
    },
  )

  test('records less common ways to read files', async () => {
    const { ctx, stderr } = await runInlineTests(
      {
        'read/open.txt': '',
        'read/flags.txt': '',
        'read/update.txt': '',
        'read/handle.txt': '',
        'read/callback.txt': '',
        'read/access.txt': '',
        'read/lstat.txt': '',
        'opendir/file.txt': '',
        'readdir/file.txt': '',
        'cp/deep/file.txt': '',
        'a.test.js': `
          import fs from 'node:fs'
          import { test } from 'vitest'
          const root = import.meta.dirname + '/'
          test('a', async () => {
            fs.closeSync(fs.openSync(root + 'read/open.txt'))
            fs.closeSync(fs.openSync(root + 'read/flags.txt', fs.constants.O_RDONLY))
            fs.closeSync(fs.openSync(root + 'read/update.txt', 'r+'))
            await (await fs.promises.open(root + 'read/handle.txt')).close()
            await new Promise((resolve, reject) => {
              fs.readFile(root + 'read/callback.txt', 'utf-8', (error) => error ? reject(error) : resolve())
            })
            await fs.promises.access(root + 'read/access.txt')
            fs.lstatSync(root + 'read/lstat.txt')
            for await (const _ of await fs.promises.opendir(root + 'opendir')) {}
            await fs.promises.readdir(root + 'readdir')
            fs.cpSync(root + 'cp', root + 'output', { recursive: true })
            fs.readFileSync(root + 'output/deep/file.txt')
          })
        `,
      },
      record({ fs: true }),
    )
    expect(stderr).toBe('')
    expect(readRecords(ctx)).toMatchInlineSnapshot(`
      {
        "a.test.js": [
          "a.test.js",
          "cp",
          "cp/deep",
          "cp/deep/file.txt",
          "opendir",
          "read/access.txt",
          "read/callback.txt",
          "read/flags.txt",
          "read/handle.txt",
          "read/lstat.txt",
          "read/open.txt",
          "read/update.txt",
          "readdir",
        ],
      }
    `)
  })

  test('does not record files that tests write in less common ways', async () => {
    const { ctx, stderr } = await runInlineTests(
      {
        'a.test.js': `
          import fs from 'node:fs'
          import { finished } from 'node:stream/promises'
          import { test } from 'vitest'
          const root = import.meta.dirname + '/'
          test('a', async () => {
            await finished(fs.createWriteStream(root + 'stream.txt').end('stream'))
            fs.appendFileSync(root + 'append.txt', '')
            fs.closeSync(fs.openSync(root + 'open.txt', 'w'))
            fs.closeSync(fs.openSync(root + 'flags.txt', fs.constants.O_WRONLY | fs.constants.O_CREAT))
            await fs.promises.writeFile(root + 'promise.txt', '')
            for (const name of ['stream', 'append', 'open', 'flags', 'promise']) {
              fs.readFileSync(root + name + '.txt')
            }
          })
        `,
      },
      record({ fs: true }),
    )
    expect(stderr).toBe('')
    expect(readRecords(ctx)).toEqual({ 'a.test.js': ['a.test.js'] })
  })

  test('records only files inside of the workspace and outside of node_modules', async () => {
    const outside = useFS(join(tmpdir(), `vitest-test-${crypto.randomUUID()}`), {
      'outside.txt': '',
    })
    const { root } = useTmpFS({
      'pnpm-workspace.yaml': '',
      'packages/shared/data.txt': '',
      'packages/app/vitest.config.js': 'export default {}',
      'packages/app/node_modules/dep/data.txt': '',
      'packages/app/a.test.js': `
        import fs from 'node:fs'
        import { test } from 'vitest'
        test('a', () => {
          fs.readFileSync(import.meta.dirname + '/../shared/data.txt')
          fs.readFileSync(import.meta.dirname + '/node_modules/dep/data.txt')
          // a linked package of the workspace
          fs.readFileSync(import.meta.dirname + '/node_modules/shared/data.txt')
          fs.readFileSync(${JSON.stringify(resolve(outside.root, 'outside.txt'))})
        })
      `,
    })
    const app = resolve(root, 'packages/app')
    symlinkSync(resolve(root, 'packages/shared'), resolve(app, 'node_modules/shared'), 'junction')

    const { ctx, stderr } = await runVitest({ root: app, ...record({ fs: true }) })
    expect(stderr).toBe('')
    const path = resolve(ctx!.viteConfig.cacheDir, 'dependencies.json')
    const { modules } = JSON.parse(readFileSync(path, 'utf-8')).projects['']
    expect(modules.filter((file: string) => file.endsWith('.txt'))).toEqual(['../shared/data.txt'])
  })

  test('records files of a project outside of the root and files of the Git repository', async () => {
    const readFixtures = `
      import fs from 'node:fs'
      import { test } from 'vitest'
      test('read', () => {
        fs.readFileSync(import.meta.dirname + '/own.txt')
        fs.readFileSync(import.meta.dirname + '/../shared.txt')
      })
    `
    // the repository of Vitest has a workspace file, so the fixture has to live outside of it
    const { root } = useFS(join(tmpdir(), `vitest-test-${crypto.randomUUID()}`), {
      'shared.txt': '',
      'app/package.json': '{ "type": "module" }',
      'app/vitest.config.js': {
        test: {
          projects: [
            { test: { name: 'app', root: '.' } },
            { test: { name: 'other', root: '../other' } },
          ],
        },
      },
      'app/own.txt': '',
      'app/a.test.js': readFixtures,
      'other/package.json': '{ "type": "module" }',
      'other/own.txt': '',
      'other/b.test.js': readFixtures,
    })
    const readFiles = async () => {
      const { ctx, stderr } = await runVitest({
        root: resolve(root, 'app'),
        ...record({ fs: true }),
        alias: { vitest: resolve(import.meta.dirname, '../../../packages/vitest/dist/index.js') },
      })
      expect(stderr).toBe('')
      const path = resolve(ctx!.viteConfig.cacheDir, 'dependencies.json')
      const { projects } = JSON.parse(readFileSync(path, 'utf-8'))
      return ['app', 'other'].map((name) =>
        projects[name].modules.filter((file: string) => file.endsWith('.txt')),
      )
    }

    expect(await readFiles()).toEqual([['own.txt'], ['../other/own.txt']])

    execFileSync('git', ['init'], { cwd: root, stdio: 'ignore' })
    expect(await readFiles()).toEqual([
      ['own.txt', '../shared.txt'],
      ['../other/own.txt', '../shared.txt'],
    ])
  })

  test('records the real name of a file on a case-insensitive file system', async ({ skip }) => {
    const { root } = useTmpFS({
      'fixtures/data.txt': '',
      'a.test.js': `
        import { readFileSync } from 'node:fs'
        import { test } from 'vitest'
        test('a', () => {
          readFileSync(import.meta.dirname + '/FIXTURES/DATA.txt')
        })
      `,
    })
    skip(!existsSync(resolve(root, 'FIXTURES/DATA.txt')), 'the file system is case-sensitive')

    const { ctx, stderr } = await runVitest({ root, ...record({ fs: true }) })
    expect(stderr).toBe('')
    expect(readRecords(ctx)['a.test.js']).toContain('fixtures/data.txt')
  })

  test('does not record files copied into an existing directory', async () => {
    const { ctx, stderr } = await runInlineTests(
      {
        'source/a.txt': '',
        'source/deep/b.txt': '',
        'output/a.txt': '',
        'output/deep/b.txt': '',
        'output/existing.txt': '',
        'kept/a.txt': '',
        'a.test.js': `
          import fs from 'node:fs'
          import { test } from 'vitest'
          const root = import.meta.dirname + '/'
          test('a', () => {
            fs.cpSync(root + 'source', root + 'output', { recursive: true })
            fs.readFileSync(root + 'output/a.txt')
            fs.readFileSync(root + 'output/deep/b.txt')
            fs.readFileSync(root + 'output/existing.txt')
            fs.cpSync(root + 'source', root + 'kept', { recursive: true, force: false })
            fs.readFileSync(root + 'kept/a.txt')
          })
        `,
      },
      record({ fs: true }),
    )
    expect(stderr).toBe('')
    expect(readRecords(ctx)).toMatchInlineSnapshot(`
      {
        "a.test.js": [
          "a.test.js",
          "kept/a.txt",
          "output/existing.txt",
          "source",
          "source/a.txt",
          "source/deep",
          "source/deep/b.txt",
        ],
      }
    `)
  })

  test('does not change how node:fs behaves', async () => {
    const { ctx, stderr, testTree } = await runInlineTests(
      {
        'data.txt': 'data',
        'a.test.js': `
          import fs, { readFileSync } from 'node:fs'
          import { promisify } from 'node:util'
          import { expect, test, vi } from 'vitest'
          const file = import.meta.dirname + '/data.txt'
          const missing = import.meta.dirname + '/missing.txt'

          test('errors', async () => {
            expect(() => readFileSync(missing)).toThrow('ENOENT')
            expect(() => readFileSync()).toThrow(TypeError)
            await expect(fs.promises.readFile(missing)).rejects.toThrow('ENOENT')
            const error = await new Promise((resolve) => fs.readFile(missing, resolve))
            expect(error.code).toBe('ENOENT')
          })

          test('metadata', async () => {
            expect(readFileSync.name).toBe('readFileSync')
            expect(fs.realpathSync.native(file)).toContain('data.txt')
            expect(await promisify(fs.exists)(file)).toBe(true)
          })

          test('spies', () => {
            const spy = vi.spyOn(fs, 'readFileSync').mockReturnValue('mocked')
            expect(fs.readFileSync(missing)).toBe('mocked')
            spy.mockRestore()
            expect(fs.readFileSync(file, 'utf-8')).toBe('data')
          })
        `,
        'mock.test.js': `
          import { readFileSync } from 'node:fs'
          import { expect, test, vi } from 'vitest'
          vi.mock('node:fs', () => ({ readFileSync: () => 'mocked' }))
          test('mock', () => {
            expect(readFileSync(import.meta.dirname + '/data.txt')).toBe('mocked')
          })
        `,
      },
      record({ fs: true }),
    )
    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "a.test.js": {
          "errors": "passed",
          "metadata": "passed",
          "spies": "passed",
        },
        "mock.test.js": {
          "mock": "passed",
        },
      }
    `)
    expect(readRecords(ctx)).toEqual({
      'a.test.js': ['a.test.js', 'data.txt'],
      'mock.test.js': ['mock.test.js'],
    })
  })

  test.for(['forks', 'vmForks'])('records reads of environments (%s)', async (pool) => {
    const { ctx, stderr } = await runInlineTests(
      {
        'environment.js': `
          import { readFileSync } from 'node:fs'
          import { builtinEnvironments } from 'vitest/runtime'
          readFileSync(import.meta.dirname + '/environment.txt')
          export default {
            name: 'custom',
            viteEnvironment: 'ssr',
            setup: () => ({ teardown() {} }),
            setupVM: (options) => builtinEnvironments.node.setupVM(options),
          }
        `,
        'environment.txt': '',
        'data.txt': '',
        'a.test.js': plain,
        'b.test.js': plain,
        'jsdom.test.js': `
          // @vitest-environment jsdom
          import { readFileSync } from 'node:fs'
          import { pathToFileURL } from 'node:url'
          import { test } from 'vitest'
          test('jsdom', () => {
            readFileSync(pathToFileURL(import.meta.dirname + '/data.txt'))
          })
        `,
      },
      { ...record({ fs: true }), pool, environment: './environment.js' },
    )
    expect(stderr).toBe('')
    expect(readRecords(ctx)).toEqual({
      'a.test.js': ['a.test.js', 'environment.js', 'environment.txt'],
      'b.test.js': ['b.test.js', 'environment.js', 'environment.txt'],
      'jsdom.test.js': ['data.txt', 'jsdom.test.js'],
    })
  })

  test('records files when the module runner is disabled', async () => {
    const { ctx, stderr } = await runInlineTests(
      {
        'data.txt': '',
        'reader.js': `
          import { readFileSync } from 'node:fs'
          readFileSync(import.meta.dirname + '/data.txt')
        `,
        'a.test.js': `import './reader.js'\n${plain}`,
        'b.test.js': plain,
      },
      { cache: true, experimental: { recordDependencies: true, viteModuleRunner: false } },
    )
    expect(stderr).toBe('')
    expect(readRecords(ctx)).toEqual({
      'a.test.js': ['a.test.js', 'data.txt', 'reader.js'],
      'b.test.js': ['b.test.js'],
    })
  })

  test('does not record files that tests create', async () => {
    const config = { ...record({ fs: true }), $cliOptions: { sinceLastRun: true } }
    const { ctx, fs, stderr } = await runInlineTests(
      {
        'source.txt': 'source',
        'existing/file.txt': '',
        'write.test.js': `
          import fs from 'node:fs'
          import { mkdtemp } from 'node:fs/promises'
          import { promisify } from 'node:util'
          import { test } from 'vitest'
          const root = import.meta.dirname
          test('write', async () => {
            // creates the cache only when it is missing
            try {
              fs.readFileSync(root + '/cache.txt')
            } catch {
              fs.writeFileSync(root + '/cache.txt', '')
            }
            fs.readFileSync(root + '/cache.txt')

            fs.mkdirSync(root + '/out/deep', { recursive: true })
            fs.copyFileSync(root + '/source.txt', root + '/out/deep/copy.txt')
            fs.readFileSync(root + '/out/deep/copy.txt')
            fs.readdirSync(root + '/out')

            for (const temp of [
              fs.mkdtempSync(root + '/temp-'),
              await mkdtemp(root + '/temp-'),
              await promisify(fs.mkdtemp)(root + '/temp-'),
            ]) {
              fs.readdirSync(temp)
            }

            fs.mkdirSync(root + '/existing', { recursive: true })
            fs.readFileSync(root + '/existing/file.txt')
          })
        `,
      },
      config,
    )
    expect(stderr).toBe('')
    expect(readRecords(ctx)).toMatchInlineSnapshot(`
      {
        "write.test.js": [
          "existing/file.txt",
          "source.txt",
          "write.test.js",
        ],
      }
    `)

    const unchanged = await runVitest({ root: fs.root, ...config })
    expect(ran(unchanged)).toEqual([])
  })

  test('runs the tests that read a changed file since the last run', async () => {
    const config = { ...record({ fs: true }), $cliOptions: { sinceLastRun: true } }
    const { fs, stderr } = await runInlineTests(
      {
        'data.txt': 'one',
        'list/a.txt': '',
        'read.test.js': `
          import { readFileSync } from 'node:fs'
          import { test } from 'vitest'
          test('read', () => {
            readFileSync(import.meta.dirname + '/data.txt')
          })
        `,
        'list.test.js': `
          import { readdirSync } from 'node:fs'
          import { test } from 'vitest'
          test('list', () => {
            readdirSync(import.meta.dirname + '/list')
          })
        `,
        'plain.test.js': plain,
      },
      config,
    )
    expect(stderr).toBe('')

    fs.editFile('data.txt', () => 'two')
    expect(ran(await runVitest({ root: fs.root, ...config }))).toEqual(['read.test.js'])

    fs.createFile('list/b.txt', '')
    expect(ran(await runVitest({ root: fs.root, ...config }))).toEqual(['list.test.js'])
  })

  test('records existing files that a test fails to create, moves or restores', async () => {
    const { ctx, stderr } = await runInlineTests(
      {
        'exclusive.txt': '',
        'copied.txt': '',
        'moved.txt': '',
        'blob.txt': '',
        'directory/file.txt': '',
        'a.test.js': `
          import fs from 'node:fs'
          import { expect, test } from 'vitest'
          const root = import.meta.dirname + '/'
          test('a', async () => {
            expect(() => fs.writeFileSync(root + 'exclusive.txt', '', { flag: 'wx' })).toThrow()
            fs.readFileSync(root + 'exclusive.txt')
            expect(() =>
              fs.copyFileSync(root + 'a.test.js', root + 'copied.txt', fs.constants.COPYFILE_EXCL),
            ).toThrow()
            fs.readFileSync(root + 'copied.txt')
            expect(() => fs.symlinkSync(root, root + 'directory')).toThrow()
            fs.readFileSync(root + 'directory/file.txt')
            fs.renameSync(root + 'moved.txt', root + 'temp.txt')
            fs.renameSync(root + 'temp.txt', root + 'moved.txt')
            fs.readFileSync(root + 'moved.txt')
            await fs.openAsBlob(root + 'blob.txt')
            await expect(fs.promises.mkdtemp(root + 'missing/x')).rejects.toThrow('ENOENT')
          })
        `,
      },
      record({ fs: true }),
    )
    expect(stderr).toBe('')
    expect(readRecords(ctx)).toMatchInlineSnapshot(`
      {
        "a.test.js": [
          "a.test.js",
          "blob.txt",
          "copied.txt",
          "directory/file.txt",
          "exclusive.txt",
          "moved.txt",
        ],
      }
    `)
  })

  test.for([
    { pool: 'forks', isolate: false },
    { pool: 'vmThreads', isolate: true },
  ])('records a file that a previous test file replaced ($pool)', async (options) => {
    const { ctx, stderr } = await runInlineTests(
      {
        'shared.txt': 'shared',
        'a.test.js': `
          import fs from 'node:fs'
          import { test } from 'vitest'
          // the larger test file runs first
          test('a', () => {
            const file = import.meta.dirname + '/shared.txt'
            const content = fs.readFileSync(file)
            fs.rmSync(file)
            fs.writeFileSync(file, 'changed')
            fs.writeFileSync(file, content)
          })
        `,
        'b.test.js': `
          import fs from 'node:fs'
          import { test } from 'vitest'
          test('b', () => {
            fs.readFileSync(import.meta.dirname + '/shared.txt')
          })
        `,
      },
      { ...record({ fs: true }), ...options, fileParallelism: false },
    )
    expect(stderr).toBe('')
    expect(readRecords(ctx)).toEqual({
      'a.test.js': ['a.test.js', 'shared.txt'],
      'b.test.js': ['b.test.js', 'shared.txt'],
    })
  })

  test('does not record invalid paths and replaced outputs of the previous run', async () => {
    const config = { ...record({ fs: true }), $cliOptions: { sinceLastRun: true } }
    const { fs, stderr } = await runInlineTests(
      {
        'a.test.js': `
          import fs from 'node:fs'
          import { rm } from 'node:fs/promises'
          import { test } from 'vitest'
          const root = import.meta.dirname
          test('a', async () => {
            fs.existsSync('\\0virtual')
            fs.existsSync('a'.repeat(10_000))
            if (fs.existsSync(root + '/out.txt')) {
              fs.rmSync(root + '/out.txt')
            }
            fs.writeFileSync(root + '/out.txt', '')
            for (const name of ['/sync', '/async']) {
              if (fs.existsSync(root + name)) {
                fs.readdirSync(root + name)
              }
              if (name === '/sync') {
                fs.rmSync(root + name, { recursive: true, force: true })
              } else {
                await rm(root + name, { recursive: true, force: true })
              }
              fs.mkdirSync(root + name)
              fs.writeFileSync(root + name + '/file.txt', '')
            }
          })
        `,
      },
      config,
    )
    expect(stderr).toBe('')

    fs.editFile('a.test.js', (content) => `${content}\n`)
    const second = await runVitest({ root: fs.root, ...config })
    expect(ran(second)).toEqual(['a.test.js'])
    expect(readRecords(second.ctx)).toEqual({ 'a.test.js': ['a.test.js'] })
    expect(ran(await runVitest({ root: fs.root, ...config }))).toEqual([])
  })

  test('ignores records made without an option that is enabled now', async () => {
    const sinceLastRun = { $cliOptions: { sinceLastRun: true } }
    const { fs, stderr } = await runInlineTests({ 'a.test.js': plain }, record({ fs: false }))
    expect(stderr).toBe('')

    const enabled = { root: fs.root, ...record({ fs: true }), ...sinceLastRun }
    expect(ran(await runVitest(enabled))).toEqual(['a.test.js'])
    expect(ran(await runVitest(enabled))).toEqual([])

    // the records only have more files than necessary
    const disabled = { root: fs.root, ...record({ fs: false }), ...sinceLastRun }
    expect(ran(await runVitest(disabled))).toEqual([])
  })

  test('records the symlinks and the target of a file', async () => {
    const { root } = useTmpFS({
      'first/data.txt': '',
      'second/data.txt': '',
      'link.test.js': `
        import { readFileSync } from 'node:fs'
        import { test } from 'vitest'
        test('link', () => {
          readFileSync(import.meta.dirname + '/link/data.txt')
        })
      `,
      'plain.test.js': plain,
    })
    const link = (target: string, name: string) =>
      symlinkSync(resolve(root, target), resolve(root, name), 'junction')
    link('first', 'current')
    link('current', 'link')

    const config = { root, ...record({ fs: true }) }
    const { ctx, stderr } = await runVitest(config)
    expect(stderr).toBe('')
    expect(readRecords(ctx)['link.test.js']).toEqual([
      'current',
      'first/data.txt',
      'link',
      'link.test.js',
      'link/data.txt',
    ])

    const sinceLastRun = { ...config, $cliOptions: { sinceLastRun: true } }
    expect(ran(await runVitest(sinceLastRun))).toEqual([])

    rmSync(resolve(root, 'current'), { recursive: true })
    link('second', 'current')
    expect(ran(await runVitest({ ...config, related: ['current'] }))).toEqual(['link.test.js'])
    rmSync(resolve(root, 'current'), { recursive: true })
    link('first', 'current')
    expect(ran(await runVitest(sinceLastRun))).toEqual(['link.test.js'])
  })

  test('records what a shared module reads for every test file that imports it', async () => {
    const { ctx, stderr } = await runInlineTests(
      {
        'data.txt': '',
        'late.txt': '',
        'recorded.txt': '',
        'shared.js': `
          import { readFileSync } from 'node:fs'
          import { setTimeout } from 'node:timers/promises'
          import { recordDependency } from 'vitest'
          const root = import.meta.dirname
          readFileSync(root + '/data.txt')
          recordDependency(root + '/recorded.txt')
          await setTimeout(1)
          readFileSync(root + '/late.txt')
          export const read = (file) => readFileSync(root + '/' + file)
        `,
        'own.txt': '',
        'a.test.js': `
          import { test } from 'vitest'
          import { read } from './shared.js'
          test('a', () => {
            read('own.txt')
          })
        `,
        'b.test.js': `import './shared.js'\n${plain}`,
        'c.test.js': plain,
      },
      { ...record({ fs: true }), isolate: false, fileParallelism: false },
    )
    expect(stderr).toBe('')
    expect(readRecords(ctx)).toMatchInlineSnapshot(`
      {
        "a.test.js": [
          "a.test.js",
          "data.txt",
          "late.txt",
          "own.txt",
          "recorded.txt",
          "shared.js",
        ],
        "b.test.js": [
          "b.test.js",
          "data.txt",
          "late.txt",
          "own.txt",
          "recorded.txt",
          "shared.js",
        ],
        "c.test.js": [
          "c.test.js",
          "own.txt",
        ],
      }
    `)
  })

  test.for([
    [true, ['a.test.js', 'data.txt', '<any file>']],
    [{ childProcess: false }, ['a.test.js', 'data.txt']],
    [{ fs: false }, ['a.test.js', '<any file>']],
    [{ fs: false, childProcess: false }, ['a.test.js']],
  ] as const)('is enabled by default (%j)', async ([options, expected]) => {
    const { ctx, stderr } = await runInlineTests(
      {
        'data.txt': '',
        'a.test.js': `
          import { execFileSync } from 'node:child_process'
          import { readFileSync } from 'node:fs'
          import { test } from 'vitest'
          test('a', () => {
            readFileSync(import.meta.dirname + '/data.txt')
            execFileSync(process.execPath, ['--version'])
          })
        `,
      },
      record(options),
    )
    expect(stderr).toBe('')
    expect(readRecords(ctx)).toEqual({ 'a.test.js': expected })
  })
})

test('recordDependencies.childProcess runs the tests that launch a program after any change', async () => {
  const config = record({ fs: false })
  const launch = (code: string) => `
    import childProcess, { execFileSync, execSync, fork, spawn } from 'node:child_process'
    import { once } from 'node:events'
    import { tmpdir } from 'node:os'
    import { test } from 'vitest'
    const node = process.execPath
    test('launch', async () => {
      ${code}
    })
  `
  const { ctx, fs, stderr } = await runInlineTests(
    {
      'unrelated.txt': '',
      'script.js': '',
      'sync.test.js': launch(`execFileSync(node, ['--version'])`),
      'shell.test.js': launch(`execSync('node --version')`),
      'async.test.js': launch(`await once(spawn(node, ['--version']), 'close')`),
      'fork.test.js': launch(`await once(fork(import.meta.dirname + '/script.js'), 'close')`),
      'outside.test.js': launch(
        `childProcess.spawnSync(node, ['--version'], { cwd: tmpdir(), env: {} })`,
      ),
      'argument.test.js': launch(
        `childProcess.spawnSync(node, [import.meta.dirname + '/script.js'], { cwd: tmpdir() })`,
      ),
      'env.test.js': launch(
        `childProcess.spawnSync(node, ['--version'], { cwd: tmpdir(), env: { DIR: import.meta.dirname } })`,
      ),
      'plain.test.js': plain,
    },
    config,
  )
  expect(stderr).toBe('')
  expect(readRecords(ctx)).toMatchInlineSnapshot(`
    {
      "argument.test.js": [
        "argument.test.js",
        "<any file>",
      ],
      "async.test.js": [
        "async.test.js",
        "<any file>",
      ],
      "env.test.js": [
        "env.test.js",
        "<any file>",
      ],
      "fork.test.js": [
        "fork.test.js",
        "<any file>",
      ],
      "outside.test.js": [
        "outside.test.js",
      ],
      "plain.test.js": [
        "plain.test.js",
      ],
      "shell.test.js": [
        "shell.test.js",
        "<any file>",
      ],
      "sync.test.js": [
        "sync.test.js",
        "<any file>",
      ],
    }
  `)

  const changed = await runVitest({ root: fs.root, ...config, related: ['unrelated.txt'] })
  expect(changed.stderr).toBe('')
  expect(ran(changed)).toMatchInlineSnapshot(`
    [
      "argument.test.js",
      "async.test.js",
      "env.test.js",
      "fork.test.js",
      "shell.test.js",
      "sync.test.js",
    ]
  `)
})

test.for(['forks', 'threads', 'vmThreads'])(
  'recordDependencies.workerThreads marks the tests that start a worker (%s)',
  async (pool) => {
    const files = {
      'worker.js': '',
      'worker.test.js': `
        import { once } from 'node:events'
        import { Worker } from 'node:worker_threads'
        import { expect, test } from 'vitest'
        class CustomWorker extends Worker {}
        test('worker', async () => {
          for (const Class of [Worker, CustomWorker]) {
            const worker = new Class(new URL('./worker.js', import.meta.url))
            expect(worker).toBeInstanceOf(Class)
            expect(worker).toBeInstanceOf(Worker)
            await once(worker, 'exit')
          }
        })
      `,
      'plain.test.js': plain,
    }
    const enabled = await runInlineTests(files, { ...record(true), pool })
    expect(enabled.stderr).toBe('')
    expect(readRecords(enabled.ctx)).toEqual({
      'plain.test.js': ['plain.test.js'],
      'worker.test.js': ['worker.test.js', '<any file>'],
    })

    const disabled = await runInlineTests(files, { ...record({ workerThreads: false }), pool })
    expect(disabled.stderr).toBe('')
    expect(readRecords(disabled.ctx)).toEqual({
      'plain.test.js': ['plain.test.js'],
      'worker.test.js': ['worker.test.js'],
    })
  },
)

test('--changed runs the tests that list a directory with an added or deleted file', async () => {
  const config = record({ fs: true })
  const list = (directory: string) => `
    import { readdirSync } from 'node:fs'
    import { test } from 'vitest'
    test('list', () => {
      readdirSync(import.meta.dirname + '/${directory}')
    })
  `
  const { fs, stderr } = await runInlineTests(
    {
      '.gitignore': 'node_modules',
      'added/a.txt': '',
      'deleted/a.txt': '',
      'deleted/b.txt': '',
      'modified/a.txt': '',
      'added.test.js': list('added'),
      'deleted.test.js': list('deleted'),
      'modified.test.js': list('modified'),
    },
    config,
  )
  expect(stderr).toBe('')

  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: fs.root, encoding: 'utf-8', stdio: 'pipe' }).trim()
  const commit = (...parents: string[]) => {
    git('add', '-A')
    const hash = git(
      ...['-c', 'user.name=vitest', '-c', 'user.email=vitest@test'],
      ...['commit-tree', git('write-tree'), '-m', 'test'],
      ...parents.flatMap((parent) => ['-p', parent]),
    )
    git('update-ref', 'HEAD', hash)
    return hash
  }
  git('init')
  const base = commit()

  fs.createFile('added/new/b.txt', '')
  rmSync(fs.resolveFile('deleted/b.txt'))
  fs.editFile('modified/a.txt', () => 'modified')

  const expected = ['added.test.js', 'deleted.test.js']
  expect(ran(await runVitest({ root: fs.root, ...config, changed: true }))).toEqual(expected)

  git('add', '-N', '.')
  expect(ran(await runVitest({ root: fs.root, ...config, changed: true }))).toEqual(expected)

  git('add', '-A')
  expect(ran(await runVitest({ root: fs.root, ...config, changed: true }))).toEqual(expected)

  commit(base)
  expect(ran(await runVitest({ root: fs.root, ...config, changed: base }))).toEqual(expected)
})
