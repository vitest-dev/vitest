import { expect, test } from 'vitest'
import {
  BY_NAME_CONFIG_SNIPPET,
  comparePools,
  ORDERED_SEQUENCER,
  poolConfigExpr,
  RECORD_PID,
} from './helpers.ts'

test('basic pass, fail, and worker argv/execArgv', async () => {
  await comparePools(
    {
      'fail.test.ts': `
        import { expect, test } from 'vitest'
        test('fail', () => { expect(1).toBe(2) })
      `,
      'pass.test.ts': `
        import { expect, test } from 'vitest'
        test('pass', () => {
          expect(process.argv.length).toBeGreaterThan(1)
          expect(process.argv[1].replaceAll('\\\\', '/').endsWith('workers/forks.js')).toBe(true)
        })
      `,
    },
    { expectedExitCode: 1 },
  )
})

test.each([true, false])(
  'isolate=%s isolates or shares globalThis and worker fixtures in one host',
  async (isolate) => {
    await comparePools(
      {
        'fixtures.ts': `
        import { test as base } from 'vitest'
        export function countFile() {
          globalThis.__nodeInstancesFiles = (globalThis.__nodeInstancesFiles ?? 0) + 1
          return globalThis.__nodeInstancesFiles
        }
        export const test = base.extend({
          setUpAt: [async ({}, use) => use(globalThis.__nodeInstancesFiles), { scope: 'worker' }],
        })
      `,
        '1-first.test.ts': `
        ${RECORD_PID}
        import { expect } from 'vitest'
        import { countFile, test } from './fixtures.ts'
        const files = countFile()
        test('a worker fixture', ({ setUpAt }) => {
          expect({ files, setUpAt }).toEqual({ files: 1, setUpAt: 1 })
        })
      `,
        '2-second.test.ts': `
        ${RECORD_PID}
        import { expect } from 'vitest'
        import { countFile, test } from './fixtures.ts'
        const files = countFile()
        test('a worker fixture', ({ setUpAt }) => {
          expect({ files, setUpAt }).toEqual({ files: ${isolate ? 1 : 2}, setUpAt: 1 })
        })
      `,
      },
      {
        config: { isolate, maxWorkers: 1, sequence: { sequencer: ORDERED_SEQUENCER } },
        expectedHosts: 1,
      },
    )
  },
)

test('restores process.cwd() between files and across project setupFiles', async () => {
  await comparePools(
    {
      'vitest.config.mjs': `
        import { nodeInstances } from '@vitest/pool-node-instances'
        ${BY_NAME_CONFIG_SNIPPET}
        export default { test: { pool: ${poolConfigExpr()}, sequence: { sequencer: ByName } } }
      `,
      'helper.ts': `export const value = 42\n`,
      'subdir/marker.txt': 'marker',
      '1-chdir.test.ts': `
        ${RECORD_PID}
        import { existsSync, realpathSync } from 'node:fs'
        import { dirname, join } from 'node:path'
        import { fileURLToPath } from 'node:url'
        import { expect, test } from 'vitest'
        const subdir = realpathSync.native(join(dirname(fileURLToPath(import.meta.url)), 'subdir'))
        test('process.chdir() changes cwd and missing dir throws ENOENT', async () => {
          process.chdir(subdir)
          expect(realpathSync.native(process.cwd())).toBe(subdir)
          expect(existsSync('marker.txt')).toBe(true)
          expect(() => process.chdir(join(subdir, 'missing'))).toThrow(expect.objectContaining({ code: 'ENOENT' }))
          expect(realpathSync.native(process.cwd())).toBe(subdir)
          const { value } = await import('./helper.ts')
          expect(value).toBe(42)
        })
      `,
      '2-after-chdir.test.ts': `
        ${RECORD_PID}
        import { existsSync, realpathSync } from 'node:fs'
        import { dirname } from 'node:path'
        import { fileURLToPath } from 'node:url'
        import { expect, test } from 'vitest'
        test('the next file starts back in the root directory', () => {
          expect(realpathSync.native(process.cwd())).toBe(realpathSync.native(dirname(fileURLToPath(import.meta.url))))
          expect(existsSync('vitest.config.mjs')).toBe(true)
          expect(existsSync('marker.txt')).toBe(false)
        })
      `,
    },
    { cli: true, cliArgs: ['--maxWorkers=1'], expectedHosts: 1 },
  )

  const setupChdir = `import { fileURLToPath } from 'node:url'\nprocess.chdir(fileURLToPath(new URL('.', import.meta.url)))\n`
  const checkLibCwd = `
    import { realpathSync } from 'node:fs'
    import { dirname } from 'node:path'
    import { fileURLToPath } from 'node:url'
    import { expect, test } from 'vitest'
    test('setupFiles changes cwd to project', () => {
      expect(realpathSync.native(process.cwd())).toBe(realpathSync.native(dirname(fileURLToPath(import.meta.url))))
    })
  `
  const projCfg = (withSetup: boolean) => `
    import { nodeInstances } from '@vitest/pool-node-instances'
    export default { test: { pool: ${poolConfigExpr()}${withSetup ? `, setupFiles: ['./setup.chdir.ts']` : ''} } }
  `
  await comparePools(
    {
      'vitest.config.mjs': `
        ${BY_NAME_CONFIG_SNIPPET}
        export default { test: { projects: ['packages/*'], sequence: { sequencer: ByName } } }
      `,
      'packages/lib1/setup.chdir.ts': setupChdir,
      'packages/lib1/vitest.config.mjs': projCfg(true),
      'packages/lib1/cwd.test.ts': checkLibCwd,
      'packages/lib2/setup.chdir.ts': setupChdir,
      'packages/lib2/vitest.config.mjs': projCfg(true),
      'packages/lib2/cwd.test.ts': checkLibCwd,
      'packages/lib3/vitest.config.mjs': projCfg(false),
      'packages/lib3/cwd.test.ts': `
        import { realpathSync } from 'node:fs'
        import { dirname, join } from 'node:path'
        import { fileURLToPath } from 'node:url'
        import { expect, test } from 'vitest'
        test('cwd returns to where Vitest started', () => {
          const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
          expect(realpathSync.native(process.cwd())).toBe(realpathSync.native(rootDir))
        })
      `,
    },
    { cli: true, cliArgs: ['--maxWorkers=1'] },
  )
})

test('restores TZ, process.env, and umask after each file', async () => {
  const currentUmask = process.umask(0o022)
  process.umask(currentUmask)
  const mainUmask = currentUmask.toString(8)

  const savedTz = process.env.TZ
  const hasSavedTz = Object.hasOwn(process.env, 'TZ')
  process.env.TZ = 'UTC'
  try {
    await comparePools(
      {
        '1-change.test.ts': `
          ${RECORD_PID}
          import { expect, test } from 'vitest'
          const date = new Date('2026-01-01T00:00:00Z')
          test('mutates TZ, process.env, and umask', () => {
            expect(date.getHours()).toBe(0)
            process.env.TZ = 'Asia/Tokyo'
            expect(date.getHours()).toBe(9)
            process.env.NODE_INSTANCES_FIXTURE = 'changed'
            const umask = Number.parseInt(process.env.MAIN_UMASK ?? '', 8) ^ 0o200
            process.umask(umask)
            expect(process.umask(umask)).toBe(umask)
          })
        `,
        '2-after.test.ts': `
          ${RECORD_PID}
          import { expect, test } from 'vitest'
          test('restores baseline TZ, process.env, and umask inherited from main process', () => {
            expect(new Date('2026-01-01T00:00:00Z').getHours()).toBe(0)
            expect(process.env.TZ).toBe('UTC')
            const umask = process.umask(0o022)
            process.umask(umask)
            expect(umask.toString(8)).toBe(process.env.MAIN_UMASK)
            expect(process.env.NODE_INSTANCES_FIXTURE).toBeUndefined()
            delete process.env.TZ
          })
        `,
        '3-after-delete.test.ts': `
          ${RECORD_PID}
          import { expect, test } from 'vitest'
          test('restores baseline TZ even after previous file deleted process.env.TZ', () => {
            expect(process.env.TZ).toBe('UTC')
            expect(new Date('2026-01-01T00:00:00Z').getHours()).toBe(0)
          })
        `,
      },
      {
        config: {
          maxWorkers: 1,
          sequence: { sequencer: ORDERED_SEQUENCER },
          env: { MAIN_UMASK: mainUmask },
        },
        expectedHosts: 1,
      },
    )
  } finally {
    if (hasSavedTz) {
      process.env.TZ = savedTz
    } else {
      delete process.env.TZ
    }
  }

  await comparePools(
    {
      '1-env.test.ts': `
        ${RECORD_PID}
        import { expect, test } from 'vitest'
        test('TZ from config env option', () => {
          expect(process.env.TZ).toBe('America/New_York')
          expect(new Date('2026-01-01T00:00:00Z').getHours()).toBe(19)
          process.env.TZ = 'Asia/Tokyo'
        })
      `,
      '2-env.test.ts': `
        ${RECORD_PID}
        import { expect, test } from 'vitest'
        test('restores TZ from config env option', () => {
          expect(process.env.TZ).toBe('America/New_York')
          expect(new Date('2026-01-01T00:00:00Z').getHours()).toBe(19)
        })
      `,
    },
    {
      config: {
        maxWorkers: 1,
        sequence: { sequencer: ORDERED_SEQUENCER },
        env: { TZ: 'America/New_York' },
      },
      expectedHosts: 1,
    },
  )
})

test('keeps stdout, stderr, and stdin working across files in one host', async () => {
  const { forks, nodeInstances: ni } = await comparePools(
    {
      '1-pipe-stdout.test.ts': `
        import { Readable } from 'node:stream'
        import { pipeline } from 'node:stream/promises'
        import { test } from 'vitest'
        test('pipes to stdout', async () => {
          await pipeline(Readable.from(['PIPED-STDOUT\\n']), process.stdout)
        })
      `,
      '2-pipe-stderr.test.ts': `
        import { Readable } from 'node:stream'
        import { pipeline } from 'node:stream/promises'
        import { test } from 'vitest'
        test('pipes to stderr', async () => {
          await pipeline(Readable.from(['PIPED-STDERR\\n']), process.stderr)
        })
      `,
      '3-pipe-stdout-again.test.ts': `
        import { Readable } from 'node:stream'
        import { pipeline } from 'node:stream/promises'
        import { test } from 'vitest'
        test('pipes to stdout again', async () => {
          await pipeline(Readable.from(['PIPED-STDOUT-AGAIN\\n']), process.stdout)
        })
      `,
      '4-write.test.ts': `
        import { test } from 'vitest'
        test('writes raw and console output', () => {
          process.stdout.write('RAW-STDOUT\\n')
          process.stderr.write('RAW-STDERR\\n')
          console.log('CONSOLE-LOG')
          console.error('CONSOLE-ERROR')
        })
      `,
    },
    { config: { maxWorkers: 1, sequence: { sequencer: ORDERED_SEQUENCER } } },
  )
  for (const res of [forks, ni]) {
    const outLines = res.stdout.split(/\r?\n/)
    const errLines = res.stderr.split(/\r?\n/)
    expect(outLines).toContain('PIPED-STDOUT')
    expect(outLines).toContain('PIPED-STDOUT-AGAIN')
    expect(outLines).toContain('RAW-STDOUT')
    expect(errLines).toContain('PIPED-STDERR')
    expect(errLines).toContain('RAW-STDERR')
  }

  await comparePools(
    {
      '1-readline.test.ts': `
        ${RECORD_PID}
        import { createInterface } from 'node:readline'
        import { test } from 'vitest'
        test('readline on process.stdin stays open', async () => {
          const rl = createInterface({ input: process.stdin })
          rl.on('close', () => setImmediate(() => process.exit(0)))
          await new Promise((r) => setTimeout(r, 150))
          rl.removeAllListeners('close')
          rl.close()
        })
      `,
      '2-resume.test.ts': `
        ${RECORD_PID}
        import { Socket } from 'node:net'
        import { expect, test } from 'vitest'
        test('process.stdin is a socket that does not end', async () => {
          expect(process.stdin).toBeInstanceOf(Socket)
          let ended = false
          process.stdin.on('end', () => { ended = true })
          process.stdin.on('data', () => {})
          process.stdin.resume()
          await new Promise((r) => setTimeout(r, 150))
          expect(ended).toBe(false)
        })
      `,
      '3-later-file.test.ts': `
        ${RECORD_PID}
        import { Socket } from 'node:net'
        import { expect, test } from 'vitest'
        test('later file gets a fresh paused process.stdin that does not end', async () => {
          const stdin = process.stdin
          expect(stdin).toBeInstanceOf(Socket)
          expect(stdin.readableFlowing).toBe(null)
          expect(stdin.listenerCount('data')).toBe(0)
          let ended = false
          stdin.on('end', () => { ended = true })
          stdin.resume()
          await new Promise((r) => setTimeout(r, 150))
          expect(ended).toBe(false)
          stdin.pause()
        })
      `,
      '4-inherit.test.ts': `
        ${RECORD_PID}
        import { execFileSync } from 'node:child_process'
        import { expect, test } from 'vitest'
        test('child process inheriting stdin gets the same pipe after earlier files read stdin', () => {
          const name = execFileSync(process.execPath, ['-p', 'process.stdin.constructor.name'], {
            stdio: ['inherit', 'pipe', 'pipe'],
            encoding: 'utf8',
          })
          expect(name.trim()).toBe('Socket')
        })
      `,
    },
    {
      config: { maxWorkers: 1, sequence: { sequencer: ORDERED_SEQUENCER } },
      expectedHosts: 1,
    },
  )
})

test('closes unmanaged file descriptors and tolerates keep-alive fetch sockets between files', async () => {
  const { forks, nodeInstances: ni } = await comparePools(
    {
      '1-open.test.ts': `
        ${RECORD_PID}
        import { createReadStream, createWriteStream, fstatSync, mkdtempSync, open, openSync, writeFileSync } from 'node:fs'
        import { tmpdir } from 'node:os'
        import { join } from 'node:path'
        import { once } from 'node:events'
        import { expect, test } from 'vitest'
        const keptStreams = []
        test('leaves fds and file streams open', async () => {
          const dir = mkdtempSync(join(tmpdir(), 'node-instances-unmanaged-fds-'))
          writeFileSync(join(dir, 'read.txt'), 'hello world\\n')
          const syncFd = openSync(join(dir, 'sync.txt'), 'w')
          const asyncFd = await new Promise((res, rej) => open(join(dir, 'async.txt'), 'w', (err, fd) => (err ? rej(err) : res(fd))))
          const readStream = createReadStream(join(dir, 'read.txt'), { highWaterMark: 4 })
          await once(readStream, 'readable')
          expect(String(readStream.read())).toBe('hell')
          const writeStream = createWriteStream(join(dir, 'write.txt'))
          await once(writeStream, 'open')
          await new Promise((res, rej) => writeStream.write('hello', (err) => (err ? rej(err) : res())))
          keptStreams.push(readStream, writeStream)
          const files = [syncFd, asyncFd, readStream.fd, writeStream.fd].map((fd) => {
            const st = fstatSync(fd, { bigint: true })
            return { fd, dev: String(st.dev), ino: String(st.ino) }
          })
          writeFileSync(new URL('./state.json', import.meta.url), JSON.stringify({ dir, files }))
        })
      `,
      '2-after-open.test.ts': `
        ${RECORD_PID}
        import { existsSync, fstatSync, readFileSync, rmSync } from 'node:fs'
        import { expect, test } from 'vitest'
        const state = JSON.parse(readFileSync(new URL('./state.json', import.meta.url), 'utf8'))
        test('earlier fds are closed while inherited stdio and IPC stay open', () => {
          rmSync(state.dir, { recursive: true })
          expect(existsSync(state.dir)).toBe(false)
          const stillOpen = state.files.filter(({ fd, dev, ino }) => {
            let st
            try { st = fstatSync(fd, { bigint: true }) } catch (e) {
              expect(e).toMatchObject({ code: 'EBADF' })
              return false
            }
            return st.isFile() && String(st.dev) === dev && (ino !== '0' ? String(st.ino) === ino : st.nlink === 0n)
          })
          expect(stillOpen).toEqual([])
          expect(() => fstatSync(0)).not.toThrow()
          expect(() => fstatSync(1)).not.toThrow()
          expect(() => fstatSync(2)).not.toThrow()
          expect(process.connected).toBe(true)
          expect(typeof process.send).toBe('function')
          process.stdout.write('AFTER-UNMANAGED-FDS-STDOUT\\n')
          process.stderr.write('AFTER-UNMANAGED-FDS-STDERR\\n')
        })
      `,
    },
    {
      config: { maxWorkers: 1, sequence: { sequencer: ORDERED_SEQUENCER } },
      expectedHosts: 1,
    },
  )
  for (const res of [forks, ni]) {
    expect(res.stdout).toContain('AFTER-UNMANAGED-FDS-STDOUT')
    expect(res.stderr).toContain('AFTER-UNMANAGED-FDS-STDERR')
  }

  const fetchTest = `
    ${RECORD_PID}
    import { expect, inject, test } from 'vitest'
    test('fetch() keeps connection open', async () => {
      const response = await fetch(\`http://127.0.0.1:\${inject('port')}/\`)
      expect(await response.text()).toBe('ok')
      expect(response.headers.get('connection')).toBe('keep-alive')
    })
  `
  await comparePools(
    {
      'vitest.config.mjs': `
        import { nodeInstances } from '@vitest/pool-node-instances'
        ${BY_NAME_CONFIG_SNIPPET}
        export default {
          test: {
            pool: ${poolConfigExpr()},
            sequence: { sequencer: ByName },
            globalSetup: ['./global-setup.ts'],
          },
        }
      `,
      'global-setup.ts': `
        import { once } from 'node:events'
        import { createServer } from 'node:http'
        export default async function (project) {
          const server = createServer((_req, res) => res.end('ok'))
          server.keepAliveTimeout = 60_000
          await once(server.listen(0, '127.0.0.1'), 'listening')
          project.provide('port', server.address().port)
          return () => new Promise((resolve) => {
            server.closeAllConnections()
            server.close(() => resolve())
          })
        }
      `,
      '1-fetch.test.ts': fetchTest,
      '2-fetch.test.ts': fetchTest,
    },
    { config: { maxWorkers: 1 }, expectedHosts: 1 },
  )
})

test('isolates vi.mock without viteModuleRunner, process globals, libuv/wasm callbacks, Buffer IPC, and hook primordials', async () => {
  await comparePools(
    {
      'dep.ts': `export const value = 'real'\n`,
      '1-mock.test.ts': `
        ${RECORD_PID}
        import { basename } from 'pathe'
        import { expect, test, vi } from 'vitest'
        import { value } from './dep.ts'
        vi.mock('./dep.ts', () => ({ value: 'mocked' }))
        vi.mock('pathe', () => ({ basename: () => 'mocked' }))
        test('runs without module runner and mocks modules', () => {
          expect('env' in import.meta).toBe(false)
          expect(value).toBe('mocked')
          expect(basename('/a/b.txt')).toBe('mocked')
        })
      `,
      '2-real.test.ts': `
        ${RECORD_PID}
        import { basename } from 'pathe'
        import { expect, test } from 'vitest'
        import { value } from './dep.ts'
        test('next file gets real modules', () => {
          expect(value).toBe('real')
          expect(basename('/a/b.txt')).toBe('b.txt')
        })
      `,
    },
    {
      config: {
        maxWorkers: 1,
        experimental: { viteModuleRunner: false },
        sequence: { sequencer: ORDERED_SEQUENCER },
      },
      expectedHosts: 1,
    },
  )

  await comparePools({
    'fixture-math.ts': `export const sum = (a: number, b: number) => a + b\n`,
    'process-and-callbacks.test.ts': `
      import { openAsBlob, rmSync, writeFileSync } from 'node:fs'
      import { tmpdir } from 'node:os'
      import { join } from 'node:path'
      import { isMainThread, threadId } from 'node:worker_threads'
      import { describe, expect, it, onTestFinished, test, vi } from 'vitest'

      test('looks like a child process', () => {
        expect({ send: typeof process.send, connected: process.connected, isMainThread, threadId }).toEqual({
          send: 'function',
          connected: true,
          isMainThread: true,
          threadId: 0,
        })
      })

      test('reads a Blob from fs.openAsBlob() and preserves nextTick after WebAssembly.compile()', async () => {
        const path = join(tmpdir(), \`node-instances-blob-\${process.pid}-\${Date.now()}.txt\`)
        writeFileSync(path, 'hello')
        try {
          const blob = await openAsBlob(path)
          expect(await blob.text()).toBe('hello')
        } finally {
          rmSync(path)
        }

        await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
        const order: string[] = []
        await new Promise<void>((resolve) => {
          process.nextTick(() => order.push('nextTick'))
          setImmediate(() => {
            order.push('immediate')
            resolve()
          })
        })
        expect(order).toEqual(['nextTick', 'immediate'])
      })

      describe('undefined or stubbed process', () => {
        it('imports while process is undefined', async () => {
          const realProcess = globalThis.process
          onTestFinished(() => { globalThis.process = realProcess })
          globalThis.process = undefined as any
          const mod = await import('./fixture-math')
          expect(mod.sum(2, 3)).toBe(5)
        })

        it('imports while process is stubbed', async () => {
          vi.stubGlobal('process', { badMock: true })
          onTestFinished(() => { vi.unstubAllGlobals() })
          const mod = await import('./fixture-math?stubbed')
          expect(mod.sum(2, 3)).toBe(5)
        })
      })
    `,
  })

  await comparePools(
    {
      'vitest.config.mjs': `
        import { nodeInstances } from '@vitest/pool-node-instances'
        ${BY_NAME_CONFIG_SNIPPET}
        export default {
          test: {
            pool: ${poolConfigExpr()},
            globalSetup: ['./global-setup.ts'],
            sequence: { sequencer: ByName },
          },
        }
      `,
      'dep-1.ts': `export const dep1 = 'dep-1'\n`,
      'dep-2.ts': `export const dep2 = 'dep-2'\n`,
      'global-setup.ts': `
        export default function setup(project) {
          project.provide('buf', Buffer.from('cafebabe', 'hex'))
          project.provide('nested', {
            buf: Buffer.from('01020304', 'hex'),
            bytes: new Uint8Array([9, 8, 7]),
            view: new DataView(new Uint8Array([0x12, 0x34]).buffer),
          })
          process.env.NODE_INSTANCES_IPC_ENV_CHECK = 'from-main'
          project.provide('env', process.env)
          return () => {
            const expected = {
              'sends Buffer values to the main process': 'deadbeef',
              'keeps Buffer IPC working after replacing node:v8 methods': '8badf00d',
            }
            const tests = project.vitest.state.getTestModules().flatMap((m) => [...m.children.allTests()])
            for (const [name, hex] of Object.entries(expected)) {
              const found = tests.find((t) => t.name === name)
              if (!found) throw new Error('missing test: ' + name)
              const meta = found.meta()
              if (!Buffer.isBuffer(meta.buf) || !(meta.buf.buffer instanceof ArrayBuffer) || meta.buf.toString('hex') !== hex) {
                throw new Error(name + ': invalid meta.buf')
              }
              if (!(meta.bytes instanceof Uint8Array) || Buffer.isBuffer(meta.bytes)) {
                throw new Error(name + ': invalid meta.bytes')
              }
              if (name === 'sends Buffer values to the main process' && meta.env?.NODE_INSTANCES_IPC_WORKER_ENV !== 'from-worker') {
                throw new Error(name + ': missing meta.env')
              }
            }
          }
        }
      `,
      '1-first.test.ts': `
        ${RECORD_PID}
        import { expect, inject, test } from 'vitest'
        test('receives Buffer values from provide() via inject()', () => {
          const buf = inject('buf')
          expect(Buffer.isBuffer(buf)).toBe(true)
          expect(buf instanceof Buffer).toBe(true)
          expect(buf.buffer).toBeInstanceOf(ArrayBuffer)
          expect(Object.getPrototypeOf(buf.buffer)).toBe(ArrayBuffer.prototype)
          expect(buf.toString('hex')).toBe('cafebabe')
          const nested = inject('nested')
          expect(Buffer.isBuffer(nested.buf)).toBe(true)
          expect(nested.buf.buffer).toBeInstanceOf(ArrayBuffer)
          expect(nested.buf.toString('hex')).toBe('01020304')
          expect(Buffer.isBuffer(nested.bytes)).toBe(false)
          expect(nested.bytes instanceof Uint8Array).toBe(true)
          expect(nested.bytes.buffer).toBeInstanceOf(ArrayBuffer)
          expect([...nested.bytes]).toEqual([9, 8, 7])
          expect(nested.view).toBeInstanceOf(DataView)
          expect(nested.view.buffer).toBeInstanceOf(ArrayBuffer)
          expect(nested.view.getUint16(0)).toBe(0x1234)
          expect(inject('env').NODE_INSTANCES_IPC_ENV_CHECK).toBe('from-main')
        })
        test('sends Buffer values to the main process', async ({ task }) => {
          const received = []
          const onMessage = (m) => received.push(m)
          process.on('message', onMessage)
          try {
            const mod = await import('./dep-1.ts')
            expect(mod.dep1).toBe('dep-1')
          } finally {
            process.off('message', onMessage)
          }
          expect(received.length).toBeGreaterThan(0)
          expect(received.every((m) => m instanceof Object)).toBe(true)
          const callbackError = await new Promise((resolve) => {
            expect(process.send({ custom: Buffer.from('feedface', 'hex') }, resolve)).toBe(true)
          })
          expect(callbackError).toBeNull()
          expect(() => process.send({ uncloneable: () => {} })).toThrow(Error)
          expect(() => process.send()).toThrow(TypeError)
          process.env.NODE_INSTANCES_IPC_WORKER_ENV = 'from-worker'
          task.meta.buf = Buffer.from('deadbeef', 'hex')
          task.meta.bytes = new Uint8Array([4, 5, 6])
          task.meta.env = process.env
        })
      `,
      '2-second.test.ts': `
        ${RECORD_PID}
        import v8 from 'node:v8'
        import { expect, inject, test } from 'vitest'
        test('keeps Buffer IPC working after replacing node:v8 methods', async ({ task }) => {
          expect(inject('buf').toString('hex')).toBe('cafebabe')
          const fail = () => { throw new Error('replaced v8 method') }
          Reflect.set(v8, 'serialize', fail)
          Reflect.set(v8, 'deserialize', fail)
          const mod = await import('./dep-2.ts')
          expect(mod.dep2).toBe('dep-2')
          task.meta.buf = Buffer.from('8badf00d', 'hex')
          task.meta.bytes = new Uint8Array([7, 8, 9])
        })
      `,
    },
    { config: { maxWorkers: 1 }, expectedHosts: 1 },
  )
})
