import { WebTracerProvider } from '@opentelemetry/sdk-trace-web'

const pending = new Set()

const provider = new WebTracerProvider({
  spanProcessors: [
    {
      onStart() {},
      onEnd(span) {
        const request = fetch('/__otel_spans', {
          method: 'POST',
          body: JSON.stringify({
            name: span.name,
            traceId: span.spanContext().traceId,
            id: span.spanContext().spanId,
            parent: span.parentSpanContext?.spanId,
            attributes: span.attributes,
          }),
        })
        pending.add(request)
        request.finally(() => pending.delete(request))
      },
      forceFlush: () => Promise.all(pending),
      shutdown: () => Promise.all(pending),
    },
  ],
})
provider.register()

export default provider
