import { describe, expect, test, vi } from 'vitest'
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

  test.each([
    ['4.0.10', true],
    ['4.0.10-beta.1', true],
    ['4.0.11-rc.1', true],
    ['5.0.0-beta.1', true],
    ['4.0.9-beta.1', false],
  ])('%s is Vitest v4.0.10 or later: %s', (version, expected) => {
    expect(isAtLeast(version, [4, 0, 10])).toBe(expected)
  })
})

test('platformTag starts with the platform and the architecture', () => {
  const tag = platformTag()
  expect(tag.startsWith(`${process.platform}-${process.arch}`)).toBe(true)
  if (process.platform === 'linux') {
    expect(tag).toMatch(/-(glibc|musl)$/)
  }
})

test('detect returns a reason when VITEST_POOL_NODE_INSTANCES=0 is set', () => {
  vi.stubEnv('VITEST_POOL_NODE_INSTANCES', '0')
  expect(detect()).toEqual({ reason: 'VITEST_POOL_NODE_INSTANCES=0 is set' })
})

test('nodeInstances falls back to forks when disabled unless fallback is error, and validates memoryLimit', () => {
  vi.stubEnv('VITEST_POOL_NODE_INSTANCES', '0')
  expect(nodeInstances().name).toBe('forks')
  expect(() => nodeInstances({ fallback: 'error' })).toThrow('VITEST_POOL_NODE_INSTANCES=0')
  expect(nodeInstances({ memoryLimit: '10%' }).name).toBe('forks')
  expect(() => nodeInstances({ memoryLimit: 0.5 })).toThrow(
    'memoryLimit must be a number of bytes (at least 1) or a positive percentage',
  )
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
