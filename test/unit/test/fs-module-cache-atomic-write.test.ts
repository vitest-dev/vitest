import { afterEach, describe, expect, it, vi } from 'vitest'

const { renameMock, writeFileMock, statMock, unlinkMock } = vi.hoisted(() => ({
  renameMock: vi.fn(),
  writeFileMock: vi.fn(),
  statMock: vi.fn(),
  unlinkMock: vi.fn(),
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: renameMock,
    writeFile: writeFileMock,
    stat: statMock,
    unlink: unlinkMock,
  }
})

import { atomicWriteFile, renameRetryingOnWindows } from '../../../packages/vitest/src/node/cache/fsModuleCache'

function fsError(code: string): NodeJS.ErrnoException {
  const error = new Error(`${code}: mock error`) as NodeJS.ErrnoException
  error.code = code
  return error
}

describe('renameRetryingOnWindows / atomicWriteFile', () => {
  const originalPlatform = process.platform

  afterEach(() => {
    vi.clearAllMocks()
    Object.defineProperty(process, 'platform', { value: originalPlatform })
  })

  it.each(['EPERM', 'EACCES', 'EBUSY', 'UNKNOWN'])(
    'retries %s rename failures on win32 until rename succeeds',
    async (code) => {
      Object.defineProperty(process, 'platform', { value: 'win32' })
      writeFileMock.mockResolvedValue(undefined)
      renameMock
        .mockRejectedValueOnce(fsError(code))
        .mockRejectedValueOnce(fsError(code))
        .mockResolvedValueOnce(undefined)

      await atomicWriteFile('/tmp/cache/module.js', 'export default 1')

      expect(renameMock).toHaveBeenCalledTimes(3)
    },
  )

  it('does not retry non-retryable errors on win32', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    renameMock.mockRejectedValueOnce(fsError('ENOENT'))

    await expect(renameRetryingOnWindows('/tmp/a', '/tmp/b', 100)).rejects.toThrow('ENOENT')
    expect(renameMock).toHaveBeenCalledTimes(1)
  })

  it('does not retry on non-win32 platforms', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' })
    renameMock.mockRejectedValueOnce(fsError('EPERM'))

    await expect(renameRetryingOnWindows('/tmp/a', '/tmp/b', 100)).rejects.toThrow('EPERM')
    expect(renameMock).toHaveBeenCalledTimes(1)
  })

  it('throws after maxDurationMs when retryable error persists', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    renameMock.mockRejectedValue(fsError('UNKNOWN'))

    await expect(renameRetryingOnWindows('/tmp/a', '/tmp/b', 25)).rejects.toThrow('UNKNOWN')
    expect(renameMock.mock.calls.length).toBeGreaterThanOrEqual(2)
  })
})
