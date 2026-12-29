import { trace } from '@opentelemetry/api'
import { beforeEach, describe, test } from 'vitest'

const tracer = trace.getTracer('user')

beforeEach(() => {})

describe('my suite', () => {
  test('my test', async () => {
    await tracer.startActiveSpan('my span', async (span) => {
      await new Promise((r) => setTimeout(r, 10))
      tracer.startSpan('my inner span').end()
      span.end()
    })
  })
})

test('other test', () => {})
