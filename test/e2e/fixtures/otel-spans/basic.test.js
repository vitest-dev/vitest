import { trace } from '@opentelemetry/api'
import { beforeEach, describe, test } from 'vitest'

const tracer = trace.getTracer('user')

beforeEach(() => {})

describe('suite', () => {
  test('a', async () => {
    await tracer.startActiveSpan('user:a', async (span) => {
      await new Promise((r) => setTimeout(r, 10))
      tracer.startSpan('user:a:inner').end()
      span.end()
    })
  })
})

test('b', () => {})
