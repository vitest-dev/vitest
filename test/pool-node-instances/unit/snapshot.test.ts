import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { prepareCacheDir } from '../../../packages/pool-node-instances/src/snapshot.ts'

// Windows has no user IDs or POSIX modes for these checks.
describe.skipIf(process.platform === 'win32')('prepareCacheDir', () => {
  let root: string
  let dir: string
  const mode = (path: string): number => statSync(path).mode & 0o777

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'node-instances-cache-test-'))
    dir = join(root, 'cache')
  })
  afterEach(() => {
    // A test can leave a directory that the user cannot write to.
    if (existsSync(dir)) {
      chmodSync(dir, 0o700)
    }
    rmSync(root, { recursive: true, force: true })
  })

  test('makes a new directory that only the user can use', () => {
    expect(prepareCacheDir(dir)).toBe(true)
    expect(mode(dir)).toBe(0o700)
  })

  test('does not make a temporary directory that does not exist', () => {
    const missing = join(root, 'missing')
    expect(() => prepareCacheDir(join(missing, 'cache'))).toThrow(/ENOENT/)
    expect(existsSync(missing)).toBe(false)
  })

  test('keeps the files of a directory with mode 0700', () => {
    mkdirSync(dir, { mode: 0o700 })
    writeFileSync(join(dir, 'a.blob'), '')
    expect(prepareCacheDir(dir)).toBe(true)
    expect(existsSync(join(dir, 'a.blob'))).toBe(true)
  })

  test.each(['755', '775', '777', '500'])(
    'rejects a directory with mode %s and does not change it',
    (octal) => {
      const other = Number.parseInt(octal, 8)
      mkdirSync(dir)
      writeFileSync(join(dir, 'a.blob'), '')
      chmodSync(dir, other)
      expect(prepareCacheDir(dir)).toBe(false)
      expect(mode(dir)).toBe(other)
      expect(existsSync(join(dir, 'a.blob'))).toBe(true)
    },
  )

  test('rejects a directory of another user', () => {
    mkdirSync(dir, { mode: 0o700 })
    expect(prepareCacheDir(dir, statSync(dir).uid + 1)).toBe(false)
  })

  test('rejects a symbolic link to a directory', () => {
    const target = join(root, 'target')
    mkdirSync(target, { mode: 0o700 })
    symlinkSync(target, dir)
    expect(prepareCacheDir(dir)).toBe(false)
  })

  test('rejects a file', () => {
    writeFileSync(dir, '', { mode: 0o700 })
    expect(prepareCacheDir(dir)).toBe(false)
  })
})

test('getSnapshotBlob stops a hung --build-snapshot process and removes the temporary file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'node-instances-snapshot-timeout-'))
  const cacheRoot = join(root, 'tmp')
  mkdirSync(cacheRoot, { mode: 0o700 })
  const hungEntry = join(root, 'hung-snapshot-entry.cjs')
  const pidFile = join(root, 'pid')
  writeFileSync(
    hungEntry,
    [
      'const fs = require("node:fs")',
      'process.on("SIGTERM", () => {})',
      `fs.writeFileSync(${JSON.stringify(`${pidFile}.tmp`)}, String(process.pid))`,
      `fs.renameSync(${JSON.stringify(`${pidFile}.tmp`)}, ${JSON.stringify(pidFile)})`,
      'setInterval(() => {}, 10_000)',
    ].join('\n'),
  )
  let pid: number | undefined
  try {
    vi.stubEnv('TMPDIR', cacheRoot)
    vi.stubEnv('TEMP', cacheRoot)
    vi.stubEnv('TMP', cacheRoot)
    vi.resetModules()
    const { getSnapshotBlob } =
      await import('../../../packages/pool-node-instances/src/snapshot.ts')
    expect(await getSnapshotBlob(2_000, hungEntry)).toBeUndefined()
    const raw = readFileSync(pidFile, 'utf8').trim()
    pid = Number(raw)
    expect(raw.length > 0 && Number.isInteger(pid) && pid > 0).toBe(true)
    expect(() => process.kill(pid!, 0)).toThrow()
    const dirs = readdirSync(cacheRoot)
    expect(dirs).toHaveLength(1)
    expect(readdirSync(join(cacheRoot, dirs[0]!))).toEqual([])
  } finally {
    if (pid !== undefined && Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {}
    }
    rmSync(root, { recursive: true, force: true })
  }
})

describe('snapshot blob build and discard', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'node-instances-blob-test-'))
    vi.stubEnv('TMPDIR', root)
    vi.stubEnv('TEMP', root)
    vi.stubEnv('TMP', root)
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  test('stops using a snapshot even when its path can no longer be removed as a file', async () => {
    vi.resetModules()
    const snapshot = await import('../../../packages/pool-node-instances/src/snapshot.ts')
    const blob = await snapshot.getSnapshotBlob()
    expect(blob).toBeDefined()
    rmSync(blob!)
    mkdirSync(blob!)
    snapshot.discardSnapshotBlob(blob!)
    expect(await snapshot.getSnapshotBlob()).toBeUndefined()
    expect(statSync(blob!).isDirectory()).toBe(true)
  })

  test('builds a snapshot without inheriting NODE_OPTIONS and uses a NODE_OPTIONS-independent cache key', async () => {
    vi.stubEnv('NODE_OPTIONS', '--disable-proto=delete')
    vi.resetModules()
    const first = await import('../../../packages/pool-node-instances/src/snapshot.ts')
    const blob = await first.getSnapshotBlob()
    expect(blob).toBeDefined()
    expect(existsSync(blob!)).toBe(true)

    const output = execFileSync(
      process.execPath,
      [
        '--snapshot-blob',
        blob!,
        '-p',
        'JSON.stringify({ own: Object.hasOwn(Object.prototype, "__proto__"), proto: ({}).__proto__ === Object.prototype })',
      ],
      {
        env: { ...process.env, NODE_OPTIONS: '' },
        encoding: 'utf8',
      },
    )
    expect(JSON.parse(output.trim())).toEqual({ own: true, proto: true })

    vi.stubEnv('NODE_OPTIONS', '')
    vi.resetModules()
    const second = await import('../../../packages/pool-node-instances/src/snapshot.ts')
    expect(await second.getSnapshotBlob()).toBe(blob)
  })

  test('built dist/snapshot-entry.cjs retains crypto.subtle and console.Console', async () => {
    const distEntry = join(
      import.meta.dirname,
      '../../../packages/pool-node-instances/dist/snapshot-entry.cjs',
    )
    expect(readFileSync(distEntry, 'utf8')).toContain('subtle')
    vi.resetModules()
    const snapshot = await import('../../../packages/pool-node-instances/src/snapshot.ts')
    const blob = await snapshot.getSnapshotBlob(60_000, distEntry)
    expect(blob).toBeDefined()
    const output = execFileSync(
      process.execPath,
      [
        '--snapshot-blob',
        blob!,
        '-p',
        'JSON.stringify({ console: typeof require("node:console").Console, subtle: typeof globalThis.crypto?.subtle })',
      ],
      { env: { ...process.env, NODE_OPTIONS: '' }, encoding: 'utf8' },
    )
    expect(JSON.parse(output.trim())).toEqual({ console: 'function', subtle: 'object' })
  })
})
