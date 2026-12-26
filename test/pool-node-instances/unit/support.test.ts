import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import { startVitest } from 'vitest/node'
import { nodeInstances } from '../../../packages/pool-node-instances/src/index.ts'
import { canUseSnapshotBlob } from '../../../packages/pool-node-instances/src/snapshot.ts'
import {
  detect,
  isAtLeast,
  platformTag,
} from '../../../packages/pool-node-instances/src/support.ts'

describe('isAtLeast', () => {
  test.each([
    ['26.11.0', true],
    ['26.13.0', true],
    ['27.0.0', true],
    ['26.11', true],
    ['26.11.0-rc.1', true],
    ['26.11.0-nightly20261201', true],
    ['26.11.1-rc.1', true],
    ['26.11.0+build.1', true],
    ['26.11.0-rc.1+build.1', true],
    ['26.10.9', false],
    ['26.10.9-rc.1', false],
    ['26.10.9+build.1', false],
    ['25.99.0', false],
    ['', false],
    ['invalid', false],
  ])('%s is v26.11.0 or later: %s', (version, expected) => {
    expect(isAtLeast(version, [26, 11, 0])).toBe(expected)
  })
})

test('platformTag starts with the platform and the architecture', () => {
  const tag = platformTag()
  expect(tag.startsWith(`${process.platform}-${process.arch}`)).toBe(true)
  if (process.platform === 'linux') {
    expect(tag).toMatch(/-(glibc|musl)$/)
  }
})

test('detect rejects unsupported Node.js versions and nodeInstances always throws without fallback', () => {
  const descriptor = Object.getOwnPropertyDescriptor(process.versions, 'node')!
  Object.defineProperty(process.versions, 'node', {
    ...descriptor,
    value: '24.0.0',
  })
  try {
    expect(detect()).toEqual({
      reason: `Node.js v26.11.0 or later is required (current: ${process.version})`,
    })
    expect(() => nodeInstances()).toThrow('Node.js v26.11.0 or later is required')
  } finally {
    Object.defineProperty(process.versions, 'node', descriptor)
  }
})

describe('canUseSnapshotBlob', () => {
  test('allows no flags and the flags that behave the same with the blob', () => {
    expect(canUseSnapshotBlob([])).toBe(true)
    expect(canUseSnapshotBlob(['--conditions', 'development', '--expose-gc'])).toBe(true)
    expect(
      canUseSnapshotBlob(
        ['--import=./setup.mjs'],
        '--max-old-space-size=4096 --enable-source-maps',
      ),
    ).toBe(true)
    expect(canUseSnapshotBlob(['--title', 'worker', '--disable-proto', 'delete'])).toBe(true)
    expect(canUseSnapshotBlob(['--title=worker', '--disable-proto=throw'])).toBe(true)
    expect(canUseSnapshotBlob([], '--title "worker 1" --disable-proto delete')).toBe(true)
  })

  test('does not read the value of a flag as a flag', () => {
    expect(canUseSnapshotBlob(['-C', '--experimental-eventsource'])).toBe(true)
    expect(canUseSnapshotBlob(['--title', '--experimental-eventsource'])).toBe(true)
    expect(canUseSnapshotBlob(['--disable-proto', '--no-experimental-global-navigator'])).toBe(true)
  })

  test('rejects other flags in execArgv and in NODE_OPTIONS', () => {
    expect(canUseSnapshotBlob(['--experimental-eventsource'])).toBe(false)
    expect(canUseSnapshotBlob([], '--no-experimental-global-navigator')).toBe(false)
    expect(canUseSnapshotBlob(['--experimental-eventsource'], '--title')).toBe(false)
  })
})

test('startVitest prompts to install @vitest/pool-node-instances, closes on decline, and skips non-pool commands', async () => {
  const ensureInstalled = vi.fn().mockResolvedValue(false)
  const isPackageExists = vi.fn().mockReturnValue(false)
  const prevExitCode = process.exitCode
  const tmpRoot = mkdtempSync(join(tmpdir(), 'vitest-ni-install-check-'))
  try {
    const ctx = await startVitest(
      'test',
      [],
      {
        root: tmpRoot,
        config: false,
        watch: true,
        pool: 'node-instances',
        reporters: [],
      },
      {},
      {
        packageInstaller: {
          ensureInstalled,
          isPackageExists,
        } as never,
      },
    )
    try {
      expect(ensureInstalled).toHaveBeenCalledWith(
        '@vitest/pool-node-instances',
        ctx.config.root,
        ctx.version,
      )
      expect(process.exitCode).toBe(1)
      expect(ctx.closingPromise).toBeTruthy()
    } finally {
      process.exitCode = prevExitCode
      await ctx.close()
    }

    ensureInstalled.mockClear()
    const clearCacheCtx = await startVitest(
      'test',
      [],
      {
        root: tmpRoot,
        config: false,
        watch: false,
        clearCache: true,
        pool: 'node-instances',
        reporters: [],
      },
      {},
      {
        packageInstaller: {
          ensureInstalled,
          isPackageExists,
        } as never,
      },
    )
    await clearCacheCtx.close()
    expect(ensureInstalled).not.toHaveBeenCalled()
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})
