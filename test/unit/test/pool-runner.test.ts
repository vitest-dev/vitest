import type { PoolWorker } from '../../../packages/vitest/src/node/pools/types'
import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { PoolRunner } from '../../../packages/vitest/src/node/pools/poolRunner'

class MockPoolWorker extends EventEmitter implements PoolWorker {
  readonly name = 'mock-worker'
  readonly canReuse = false

  deserialize(data: unknown): unknown {
    return data
  }

  async start(): Promise<void> {}

  async stop(): Promise<void> {}

  send(message: unknown): void {
    if (
      typeof message === 'object' &&
      message !== null &&
      'type' in message &&
      message.type === 'start'
    ) {
      queueMicrotask(() => {
        this.emit('message', {
          type: 'started',
          __vitest_worker_response__: true,
        })
      })
    }
  }
}

function createRunner(worker: PoolWorker): PoolRunner {
  const project = {
    name: 'test-project',
    config: {},
    serializedConfig: {},
    vitest: {
      config: {},
      onCancel: () => () => {},
      _traces: {
        isEnabled: () => false,
        $: (_name: string, _opts: unknown, fn: () => unknown) => fn(),
        startSpan: () => ({ end: () => {}, setAttribute: () => {}, recordException: () => {} }),
      },
      state: {
        metadata: {},
        catchError: () => {},
      },
    },
  } as any

  return new PoolRunner(
    {
      project,
      environment: { name: 'node', transformMode: 'ssr', options: null },
      method: 'run',
    },
    worker,
  )
}

describe('PoolRunner error listener handling', () => {
  it('does not throw Unhandled error event when worker exits after error listener is removed', async () => {
    const worker = new MockPoolWorker()
    const runner = createRunner(worker)
    const receivedErrors: Error[] = []

    const onTaskError = (error: Error) => {
      receivedErrors.push(error)
      runner.off('error', onTaskError)
    }
    runner.on('error', onTaskError)

    await runner.start({ workerId: 1 })

    // Simulate worker emitting error (detaching onTaskError) followed by unexpected exit
    worker.emit('error', new Error('ERR_WORKER_OUT_OF_MEMORY'))
    expect(() => worker.emit('exit', 1)).not.toThrow()
    expect(() => worker.emit('error', new Error('secondary error'))).not.toThrow()

    expect(receivedErrors).toHaveLength(1)
    expect(receivedErrors[0].message).toBe('ERR_WORKER_OUT_OF_MEMORY')
  })

  it('emits error on unexpected exit while an error listener is attached', async () => {
    const worker = new MockPoolWorker()
    const runner = createRunner(worker)
    const receivedErrors: Error[] = []

    runner.on('error', (error: Error) => {
      receivedErrors.push(error)
    })

    await runner.start({ workerId: 1 })
    worker.emit('exit', 1)

    expect(receivedErrors).toHaveLength(1)
    expect(receivedErrors[0].message).toContain('Worker exited unexpectedly with exit code 1')
  })
})
