import { expectTypeOf, test, vi } from 'vitest'

// the generator of another library
class Generator<T> {
  constructor(readonly sample: () => T) {}
}

declare module 'vitest' {
  interface RandomDrawable<T> {
    testGenerator: Generator<T>
  }
}

test('draw returns the type of the generator', ({ random }) => {
  expectTypeOf(random.draw('count', new Generator(() => 1))).toEqualTypeOf<number>()
  expectTypeOf(random.draw('names', new Generator(() => ['Alice']))).toEqualTypeOf<string[]>()
})

test('draw returns the type of a value that no adapter accepts', ({ random }) => {
  const retries = random.draw('retries', 5)
  expectTypeOf(retries).toEqualTypeOf<number>()
  expectTypeOf(random.draw('mode', 'fast')).toEqualTypeOf<string>()
  expectTypeOf(random.draw('options', { retries: 3 })).toEqualTypeOf<{ retries: number }>()
  expectTypeOf(random.draw<'fast' | 'slow'>('mode', 'fast')).toEqualTypeOf<'fast' | 'slow'>()
})

test('addRandomAdapter infers the generator and the context', () => {
  vi.addRandomAdapter({
    label: 'test generator',
    test: (value): value is Generator<unknown> => value instanceof Generator,
    generate: (generator) => {
      expectTypeOf(generator).toEqualTypeOf<Generator<unknown>>()
      const value = generator.sample()
      return { value, context: [value] }
    },
    shrink: (generator, value, context) => {
      expectTypeOf(context).toEqualTypeOf<unknown[]>()
      return [{ value, context }]
    },
  })
})
