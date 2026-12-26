import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import {
  BY_NAME_CONFIG_SNIPPET,
  comparePools,
  ORDERED_SEQUENCER,
  poolConfigExpr,
  RECORD_PID,
} from './helpers.ts'

const require = createRequire(import.meta.url)

let legacyAddonDir: string
let legacyAddonBinary: string

beforeAll(() => {
  legacyAddonDir = mkdtempSync(join(tmpdir(), 'node-instances-legacy-addon-'))
  writeFileSync(
    join(legacyAddonDir, 'legacy.cc'),
    `#include <node.h>\nnamespace { void Init(v8::Local<v8::Object>, v8::Local<v8::Value>, void*) {} }\nNODE_MODULE(NODE_GYP_MODULE_NAME, Init)\n`,
  )
  writeFileSync(
    join(legacyAddonDir, 'binding.gyp'),
    JSON.stringify({
      targets: [
        {
          target_name: 'legacy',
          sources: ['legacy.cc'],
          cflags_cc: ['-std=c++20'],
          xcode_settings: { CLANG_CXX_LANGUAGE_STANDARD: 'c++20' },
          msvs_settings: { VCCLCompilerTool: { AdditionalOptions: ['/std:c++20'] } },
        },
      ],
    }),
  )
  const nodeGyp = require.resolve('node-gyp/bin/node-gyp.js')
  execFileSync(process.execPath, [nodeGyp, 'rebuild'], { cwd: legacyAddonDir, stdio: 'pipe' })
  legacyAddonBinary = join(legacyAddonDir, 'build/Release/legacy.node')
})

afterAll(() => {
  rmSync(legacyAddonDir, { recursive: true, force: true })
})

test('handles uncaught exceptions, unhandled rejections, after-file timers, and open handles identically to forks', async () => {
  const { forks, nodeInstances: ni } = await comparePools(
    {
      '1-after-file.test.ts': `
        import { test } from 'vitest'
        test('throws after file ends', () => {
          setTimeout(() => { throw new Error('boom-after-file') }, 300)
        })
      `,
      '2-ok.test.ts': `
        import { test } from 'vitest'
        test('ok', async () => { await new Promise((r) => setTimeout(r, 500)) })
      `,
      '3-rejection.test.ts': `
        import { test } from 'vitest'
        test('unhandled rejection', async () => {
          Promise.reject(new Error('boom-rejection'))
          await new Promise((r) => setTimeout(r, 20))
        })
      `,
      '4-uncaught.test.ts': `
        import { test } from 'vitest'
        test('uncaught exception', async () => {
          setTimeout(() => { throw new Error('boom-uncaught') })
          await new Promise((r) => setTimeout(r, 20))
        })
      `,
    },
    { config: { maxWorkers: 2, sequence: { sequencer: ORDERED_SEQUENCER } }, expectedExitCode: 1 },
  )
  for (const res of [forks, ni]) {
    expect(res.stderr).toContain('boom-rejection')
    expect(res.stderr).toContain('boom-uncaught')
  }

  await comparePools({
    'busy-after.test.ts': `
      import { test } from 'vitest'
      test('keeps event loop busy after file', () => {
        setInterval(() => {
          const end = Date.now() + 50
          while (Date.now() < end) {
            // Busy loop
          }
        }, 10)
      })
    `,
    'open-handles.test.ts': `
      import { createServer } from 'node:net'
      import { test } from 'vitest'
      test('leaves server and interval open', async () => {
        const server = createServer().listen(0)
        setInterval(() => {}, 1000)
        await new Promise((r) => server.on('listening', r))
      })
    `,
    'ok-1.test.ts': `import { test } from 'vitest'\ntest('ok 1', () => {})\n`,
    'ok-2.test.ts': `import { test } from 'vitest'\ntest('ok 2', () => {})\n`,
  })
})

test.each([1, 4])(
  'handles process.exit, reallyExit, SIGKILL, and SIGTERM identically to forks (maxWorkers=%i)',
  async (maxWorkers) => {
    const { nodeInstances: ni } = await comparePools(
      {
        'exit-code.test.ts': `import { test } from 'vitest'\ntest('exitCode', () => { process.exitCode = 3 })\n`,
        'exit-in-test.test.ts': `import { test } from 'vitest'\ntest('exit', () => { process.exit(1) })\ntest('after exit', () => {})\n`,
        'exit-in-timer.test.ts': `
        import { test } from 'vitest'
        test('exit in timer', async () => {
          setTimeout(() => process.exit(2), 0)
          await new Promise((r) => setTimeout(r, 50))
        })
      `,
        'kill.test.ts': `import { test } from 'vitest'\ntest('SIGKILL', () => { process.kill(process.pid, 'SIGKILL') })\n`,
        'really-exit.test.ts': `
        import { writeSync } from 'node:fs'
        import { test } from 'vitest'
        test('reallyExit', () => {
          writeSync(2, 'REALLY-EXIT-STDERR\\n')
          ;(process as any).reallyExit(5)
        })
      `,
        'sigterm.test.ts': `
        import { expect, test } from 'vitest'
        test.skipIf(process.platform === 'win32')('SIGTERM to own process', async () => {
          const received = new Promise((r) => process.on('SIGTERM', r))
          process.kill(process.pid, 'SIGTERM')
          expect(await received).toBe('SIGTERM')
        })
      `,
        'ok-1.test.ts': `import { test } from 'vitest'\ntest('ok 1', () => {})\n`,
        'ok-2.test.ts': `import { test } from 'vitest'\ntest('ok 2', () => {})\n`,
        'ok-3.test.ts': `import { test } from 'vitest'\ntest('ok 3', () => {})\n`,
        'ok-4.test.ts': `import { test } from 'vitest'\ntest('ok 4', () => {})\n`,
      },
      { config: { maxWorkers }, expectedExitCode: 1 },
    )
    expect(ni.stderr).toContain('REALLY-EXIT-STDERR')
  },
)

test.skipIf(process.platform === 'win32')(
  'recycles host when a spawned child process outlives a test file so no zombie remains',
  async () => {
    await comparePools(
      {
        '1-spawn.test.ts': `
        ${RECORD_PID}
        import { spawn } from 'node:child_process'
        import { writeFileSync } from 'node:fs'
        import { test } from 'vitest'
        test('spawns child outliving file', () => {
          const child = spawn('sleep', ['1'], { stdio: 'ignore' })
          writeFileSync(new URL('./child-pid', import.meta.url), String(child.pid))
        })
      `,
        '2-check.test.ts': `
        ${RECORD_PID}
        import { execFileSync } from 'node:child_process'
        import { readFileSync } from 'node:fs'
        import { setTimeout as delay } from 'node:timers/promises'
        import { expect, test } from 'vitest'
        test('child is not a zombie', async () => {
          await delay(2000)
          const pid = readFileSync(new URL('./child-pid', import.meta.url), 'utf8').trim()
          let stat = ''
          if (process.platform === 'linux') {
            try {
              const raw = readFileSync(\`/proc/\${pid}/stat\`, 'utf8')
              stat = raw.slice(raw.lastIndexOf(')') + 2).split(' ')[0] ?? ''
            } catch (error) {
              if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
                throw error
              }
            }
          } else {
            try {
              stat = execFileSync('ps', ['-o', 'stat=', '-p', pid], { encoding: 'utf8' }).trim()
            } catch (error) {
              if (!(error instanceof Error && 'status' in error && error.status === 1)) {
                throw error
              }
            }
          }
          expect(stat).toBe('')
        })
      `,
      },
      {
        config: { maxWorkers: 1, sequence: { sequencer: ORDERED_SEQUENCER } },
        expectedHosts: 2,
      },
    )
  },
)

test.each([
  ['require', 'PRELOAD-THROWS: a --require module throws', undefined],
  ['import', 'PRELOAD-THROWS: an --import module throws', undefined],
  ['import-listener', 'PRELOAD-THROWS: an --import module throws', undefined],
  [
    'listener',
    'PRELOAD-THROWS: a --require module throws',
    "An 'uncaughtException' listener handled the error",
  ],
] as const)(
  'reports preload errors (%s) without hanging',
  async (mode, expectedBoth, expectedNodeInstances) => {
    const { forks, nodeInstances: ni } = await comparePools(
      {
        'vitest.config.mjs': `
        import { fileURLToPath } from 'node:url'
        import { nodeInstances } from '@vitest/pool-node-instances'
        const mode = ${JSON.stringify(mode)}
        const execArgv =
          mode === 'import'
            ? ['--import', new URL('./setup.mjs', import.meta.url).href]
            : mode === 'import-listener'
              ? ['--require', fileURLToPath(new URL('./unhandled-rejection.cjs', import.meta.url)), '--import', new URL('./setup.mjs', import.meta.url).href]
              : ['--require', fileURLToPath(new URL(mode === 'listener' ? './setup-listener.cjs' : './setup.cjs', import.meta.url))]
        export default { test: { pool: ${poolConfigExpr()}, execArgv } }
      `,
        'setup.cjs': `if (!process.env.VITEST_POOL_NODE_INSTANCES_HOST) throw new Error('PRELOAD-THROWS: a --require module throws')\n`,
        'setup.mjs': `if (!process.env.VITEST_POOL_NODE_INSTANCES_HOST) throw new Error('PRELOAD-THROWS: an --import module throws')\n`,
        'unhandled-rejection.cjs': `if (!process.env.VITEST_POOL_NODE_INSTANCES_HOST) process.on('unhandledRejection', () => {})\n`,
        'setup-listener.cjs': `
        if (!process.env.VITEST_POOL_NODE_INSTANCES_HOST) {
          process.on('uncaughtException', () => {})
          throw new Error('PRELOAD-THROWS: a --require module throws')
        }
      `,
        'a.test.ts': `import { test } from 'vitest'\ntest('a', () => {})\n`,
        'b.test.ts': `import { test } from 'vitest'\ntest('b', () => {})\n`,
      },
      { expectedExitCode: 1, expectNoTests: true },
    )
    if (mode !== 'listener') {
      expect(forks.stderr).toContain(expectedBoth)
      expect(ni.stderr).toContain(expectedBoth)
    }
    if (expectedNodeInstances) {
      expect(ni.stderr).toContain(expectedNodeInstances)
    }
  },
)

test('recovers in a new child process when a reused host crashes on create or free', async () => {
  await comparePools(
    {
      'vitest.config.mjs': `
        import { fileURLToPath } from 'node:url'
        import { nodeInstances } from '@vitest/pool-node-instances'
        ${BY_NAME_CONFIG_SNIPPET}
        export default {
          test: {
            pool: ${poolConfigExpr()},
            sequence: { sequencer: ByName },
            execArgv: ['--require', fileURLToPath(new URL('./setup.cjs', import.meta.url))],
          },
        }
      `,
      'setup.cjs': `
        const fs = require('node:fs')
        const marker = require('node:path').join(__dirname, '.crash-next-create')
        if (process.env.POOL === 'node-instances' && !process.env.VITEST_POOL_NODE_INSTANCES_HOST && fs.existsSync(marker)) {
          if (fs.readFileSync(marker, 'utf8') === String(process.pid)) {
            fs.rmSync(marker)
            process.reallyExit(139)
          }
        }
      `,
      'a-marks.test.ts': `
        import { writeFileSync } from 'node:fs'
        import { test } from 'vitest'
        test('marks host', () => {
          writeFileSync(new URL('./.crash-next-create', import.meta.url), String(process.pid))
        })
      `,
      ...Object.fromEntries(
        Array.from({ length: 6 }, (_, i) => [
          `b${i + 1}.test.ts`,
          `import { test } from 'vitest'\ntest('runs ${i + 1}', () => {})\n`,
        ]),
      ),
    },
    { config: { maxWorkers: 1 }, allowedExitWarning: 'crash-on-create' },
  )

  await comparePools(
    {
      'vitest.config.mjs': `
        import { fileURLToPath } from 'node:url'
        import { nodeInstances } from '@vitest/pool-node-instances'
        ${BY_NAME_CONFIG_SNIPPET}
        export default {
          test: {
            pool: ${poolConfigExpr()},
            sequence: { sequencer: ByName },
            execArgv: ['--require', fileURLToPath(new URL('./setup.cjs', import.meta.url))],
          },
        }
      `,
      'setup.cjs': `
        const fs = require('node:fs')
        const marker = require('node:path').join(__dirname, '.crash-on-free')
        if (process.env.POOL === 'node-instances' && process.env.VITEST_POOL_NODE_INSTANCES_HOST) {
          process.on('message', (m) => {
            if (m && m.__nodeInstancesCtl === 'free' && fs.existsSync(marker)) {
              if (fs.readFileSync(marker, 'utf8') === String(process.pid)) {
                fs.rmSync(marker)
                setImmediate(() => process.reallyExit(134))
              }
            }
          })
        }
      `,
      '1-crashes-on-free.test.ts': `
        ${RECORD_PID}
        import { writeFileSync } from 'node:fs'
        import { expect, test } from 'vitest'
        test('marks host to crash during free', () => {
          if (process.env.POOL === 'node-instances') {
            writeFileSync(new URL('./.crash-on-free', import.meta.url), String(process.pid))
          }
          expect(1).toBe(1)
        })
      `,
      '2-after.test.ts': `
        ${RECORD_PID}
        import { expect, test } from 'vitest'
        test('runs in a new child process', () => { expect(2).toBe(2) })
      `,
    },
    { config: { maxWorkers: 1 }, allowedExitWarning: 'crash-on-free', expectedHosts: 2 },
  )
})

test('adds a cause hint when a non-context-aware native addon fails to load in a second file', async () => {
  const loadTs = `
    import { appendFileSync } from 'node:fs'
    import { createRequire } from 'node:module'
    import { expect } from 'vitest'
    const require = createRequire(import.meta.url)
    const ADDON = './build/Release/legacy.node'
    const HINT = 'This child process loaded this native addon before'
    export function loadAddon() {
      try {
        require(ADDON)
      } catch (error) {
        if (!(error instanceof Error)) throw error
        expect(error.message).toContain('Module did not self-register')
        expect(error.message).toContain(HINT)
        expect(error.stack).toContain(HINT)
        appendFileSync(new URL('./hints', import.meta.url), 'hint\\n')
        return
      }
      delete require.cache[require.resolve(ADDON)]
      expect(() => require(ADDON)).toThrow(/did not self-register: '[^']*'\\.$/)
    }
  `
  const { forks, nodeInstances: ni } = await comparePools(
    {
      'load.ts': loadTs,
      'file1.test.ts': `import { test } from 'vitest'\nimport { loadAddon } from './load.ts'\ntest('file 1', loadAddon)\n`,
      'file2.test.ts': `import { test } from 'vitest'\nimport { loadAddon } from './load.ts'\ntest('file 2', loadAddon)\n`,
    },
    {
      config: { maxWorkers: 1 },
      prepare: (root) => {
        const dest = join(root, 'build/Release')
        mkdirSync(dest, { recursive: true })
        copyFileSync(legacyAddonBinary, join(dest, 'legacy.node'))
      },
    },
  )
  const countHints = (root: string) => {
    const file = join(root, 'hints')
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0
  }
  expect(countHints(forks.root)).toBe(0)
  expect(countHints(ni.root)).toBe(1)
})
