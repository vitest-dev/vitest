---
title: Property-Based Tests without a Library | Recipes
description: "Make nested and recursive test inputs with `context.random` and plain functions, without a library of generators."
---

# Property-Based Tests without a Library

A property-based test often needs an input with structure, for example an expression, a JSON value or a tree. Libraries such as [fast-check](https://fast-check.dev/) build these inputs from combinators. With [`context.random`](/guide/seeded-tests/random-values), plain functions do the same work, and the [seed](/config/seed) and [shrinking](/guide/seeded-tests/shrinking) of Vitest work for every value.

If you already have generators of fast-check and want to keep them, see [Property-Based Tests with fast-check](/guide/recipes/property-based-seed).

## A Generator Is a Function

A generator is a function that gets a random source and returns a value:

```ts
import type { RandomSource } from 'vitest'

type Gen<T> = (random: RandomSource) => T

const anyName: Gen<string> = random => random.string({ max: 8 })
const anyAge: Gen<number> = random => random.int(0, 120)
```

A generator for a bigger value calls the generators of its parts. To choose one of several generators, pick a generator with [`random.pick`](/api/random#pick), and then call it:

```ts
const primitives: Gen<unknown>[] = [
  () => null,
  random => random.bool(),
  random => random.int(-1000, 1000),
  random => random.string({ max: 8 }),
]

const anyPrimitive: Gen<unknown> = random => random.pick(primitives)(random)
```

Shrinking moves `pick` toward the first item, so put the simplest generator first. To make some generators more frequent than others, use [`random.weighted`](/api/random#weighted) in the same way:

```ts
const anyPrimitive: Gen<unknown> = random =>
  random.weighted<Gen<unknown>>([
    [() => null, 1],
    [random => random.int(-1000, 1000), 4],
    [random => random.string({ max: 8 }), 4],
  ])(random)
```

You do not need a library for this, because a combinator such as `oneOf` would only hide these 2 calls.

## Recursive Values

A recursive value, such as a tree, comes from a function that calls itself. The function gets the depth, and a node becomes less likely at each level, so the tree stays small:

```ts
import type { RandomSource } from 'vitest'

type Expr =
  | { type: 'number'; value: number }
  | { type: 'add' | 'multiply'; left: Expr; right: Expr }
  | { type: 'negate'; operand: Expr }

function anyExpr(random: RandomSource, depth = 0): Expr {
  return random.span('expr', () => {
    if (!random.bool(0.8 ** depth)) {
      return { type: 'number', value: random.int(-100, 100) }
    }
    return random.pick<(random: RandomSource) => Expr>([
      random => ({ type: 'number', value: random.int(-100, 100) }),
      random => ({
        type: random.pick(['add', 'multiply'] as const),
        left: anyExpr(random, depth + 1),
        right: anyExpr(random, depth + 1),
      }),
      random => ({ type: 'negate', operand: anyExpr(random, depth + 1) }),
    ])(random)
  })
}
```

- At depth 0, `random.bool(1)` is always true, so the pick chooses between a leaf and a node. At depth 1, the pick runs with the chance 0.8, at depth 2 with the chance 0.64, and so on. A cutoff such as `depth < 3` also stops the tree, but then no tree is deeper than 3, and up to the cutoff, a node has the same chance at each level.
- Shrinking makes `bool` false, so a node can shrink to a leaf.
- Each expression is a [span](/api/random#span) with the same label. Shrinking can then replace an expression with an expression inside it, for example `add(negate(3), 7)` with `negate(3)`.

### Measure the Size

The best factor depends on how many children a node has and how many kinds of nodes there are, so measure the trees before you choose it. Run a test like this one once, and remove it when you are done:

```ts
import { test } from 'vitest'

function size(expr: Expr): number {
  switch (expr.type) {
    case 'number': return 1
    case 'negate': return 1 + size(expr.operand)
    default: return 1 + size(expr.left) + size(expr.right)
  }
}

test('size of the expressions', ({ random }) => {
  const sizes = Array.from({ length: 10_000 }, () => size(anyExpr(random))).sort((a, b) => a - b)
  console.log({
    mean: sizes.reduce((a, b) => a + b) / sizes.length,
    median: sizes[sizes.length / 2],
    max: sizes.at(-1),
  })
})
```

For the expressions above, the factor `0.5` gives about 2.6 nodes on average, and `0.8` gives about 3.7. Compare the result with the size of the inputs that you want, or with the inputs of the fast-check generator that you replace. In a port of a fast-check test with 7 kinds of nodes, the factor `0.5` gave trees of half the size of those of fast-check, and `0.8` gave trees of about the same size.

To check in every run that some inputs are deep, add [`expect.sometimes`](/guide/seeded-tests/many-seeds#check-that-the-seeds-reach-a-case) to the test, for example `expect.sometimes(size(expr) >= 10, 'a large expression')`.

## Where to Put a Span

Shrinking changes the random numbers that a test reads. A [span](/api/random#span) marks the numbers of one value, so shrinking can remove or simplify the value as a whole, and the values after it keep their meaning. Put a span where the structure of the value is known, which is the call site:

- Several calls make one value, for example the fields of a user, or the kind and the children of a node.
- The value should have a name in the `Keep` row of shrinking, so that you can [keep it as an example](/guide/seeded-tests/kept-seeds#examples).

Two places do not help:

- **Around a single call.** A call such as `random.int()` is already one part of the input.
- **Inside a generic helper with a shared label.** For example, a `oneOf` helper that wraps each choice in `random.span('oneOf', ...)`. All values then have the same label, so shrinking can replace a value with any other value inside it, also one of another type. The `Keep` row also cannot name the values.

[`random.many`](/api/random#many) already puts each item in its own part, so an item needs a span only if you want a name for it.

## From fast-check

| fast-check                        | `context.random`                                                                                                                                                  |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fc.integer({ min, max })`        | `random.int(min, max)`                                                                                                                                            |
| `fc.constantFrom(a, b, c)`        | `random.pick([a, b, c])`                                                                                                                                          |
| `fc.oneof(arbA, arbB)`            | `random.pick([genA, genB])(random)`, or `random.weighted` for weights                                                                                             |
| `fc.record({ a: arbA, b: arbB })` | `random.span('label', () => ({ a: genA(random), b: genB(random) }))`                                                                                              |
| `fc.array(arb, { maxLength })`    | `random.many('label', () => gen(random), { max })`                                                                                                                |
| `fc.letrec`, `depthSize`          | A function that calls itself with a [depth](#recursive-values)                                                                                                    |
| `fc.double()`                     | `random.float(-Number.MAX_VALUE, Number.MAX_VALUE, { spread: 'magnitude', edgeCases: true })` ([float](/api/random#float)). Add `NaN` and `±Infinity` with a pick |
| `fc.bigInt({ min, max })`         | `random.bigint(min, max, { edgeCases: true })` ([bigint](/api/random#bigint))                                                                                     |
| `arb.map(f)`                      | `f(gen(random))`                                                                                                                                                  |
| `arb.filter(f)`                   | Build a valid value, or draw again in a loop. See [When You Cannot Build It](/guide/seeded-tests/random-values#when-you-cannot-build-it)                          |

A uniform `random.float(min, max)` almost never returns a very large or a very small float, so use `spread: 'magnitude'` when the code under test must handle any number.

### Shrinking

fast-check shrinks a value: each arbitrary has a shrinker that returns simpler values of its type. Vitest shrinks the random numbers that the test read, which it records on a [tape](/guide/seeded-tests/kept-seeds#seeds), and then runs the generators again on the simpler numbers. This has 3 effects:

- A plain function needs no shrinker. `map`, a loop that draws again and a value that depends on an earlier value all shrink, because the same code runs again.
- A shrunk value is always a value that the generator can make, so a filter or a rule in the generator is never broken.
- The structure that shrinking sees comes from `span` and `many`, and the simple values come from the first item of `pick` and from numbers near 0. Without spans, removing one number can shift the meaning of all the numbers after it.

## A Fixed Seed in the Config

If the config sets [`seed`](/config/seed) to a fixed number, every run of CI checks the same inputs, and the generators find nothing new. Use a seed that changes, for example the commit hash. See [Seeds in CI](/config/seed#seeds-in-ci).
