import { appendFileSync } from 'node:fs'
import { NodeSDK } from '@opentelemetry/sdk-node'

const out = process.env.OTEL_SPANS_OUT

const sdk = new NodeSDK({
  spanProcessors: [
    {
      onStart() {},
      onEnd(span) {
        appendFileSync(
          out,
          JSON.stringify({
            name: span.name,
            traceId: span.spanContext().traceId,
            id: span.spanContext().spanId,
            parent: span.parentSpanContext?.spanId,
            attributes: span.attributes,
          }) + '\n',
        )
      },
      forceFlush: async () => {},
      shutdown: async () => {},
    },
  ],
})
sdk.start()

export default sdk
