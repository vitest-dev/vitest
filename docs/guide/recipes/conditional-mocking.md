---
title: Conditional Mocking with vi.when | Recipes
description: "Return different values for different arguments of a mock with `vi.when`."
---

# Conditional Mocking with `vi.when`

::: tip Prerequisites
This recipe assumes you already have some familiarity with [mocking](/guide/mocking) in Vitest.
:::

When a mock needs to return different values depending on the arguments it receives, [`mockReturnValue`](/api/mock#mockreturnvalue) doesn't help because it always returns the same value. The standard approach would be to use [`mockImplementation`](/api/mock#mockimplementation) with a `switch` or a series of `if/else` statements:

```ts
db.findById.mockImplementation((id) => {
  if (id === 1) {
    return Promise.resolve({ id: 1, name: 'Ella' })
  }

  if (id === 2) {
    return Promise.resolve({ id: 2, name: 'Gracie' })
  }

  return Promise.resolve(undefined)
})
```

This works, but it becomes tedious because you have to write the argument-matching logic yourself. This is something that Vitest can handle for you when using the [`vi.when`](/api/vi#vi-when) <Version>5.0.0</Version> API.

## Pattern

`vi.when` takes an existing spy and lets you define argument-specific behaviors on top of its existing implementation.

Call `.calledWith(...args)` to declare which arguments to match. This creates a _behavior_.

Then attach an _action_ by calling a `then*` method. The action determines what happens when the behavior matches.

Multiple behaviors can be registered within the same `vi.when` chain:

```ts
import { test, vi } from 'vitest'
import { getUserById } from './user.ts'

test('returns user data', async () => {
  const db = { findById: vi.fn<FindById>() }

  vi.when(db.findById)
    .calledWith(1)
    .thenResolve({ id: 1, name: 'Ella' })
    .calledWith(2)
    .thenResolve({ id: 2, name: 'Gracie' })

  await expect(getUserById(db, 1)).resolves.toEqual({ name: 'Ella' })
  await expect(getUserById(db, 2)).resolves.toEqual({ name: 'Gracie' })
})
```

The same approach works across all mock outcome types. Here is the full set of actions and their equivalents:

| Action               | Equivalent to              | Equivalent code                 |
| -------------------- | -------------------------- | ------------------------------- |
| `thenReturn(value)`  | `mockReturnValue(value)`   | `return value`                  |
| `thenThrow(error)`   | `mockThrow(error)`         | `throw error`                   |
| `thenResolve(value)` | `mockResolvedValue(value)` | `return Promise.resolve(value)` |
| `thenReject(error)`  | `mockRejectedValue(error)` | `return Promise.reject(error)`  |

## Stacking actions

A single behavior can have multiple actions attached to it. When the behavior matches, actions are _consumed_ in **last-in-first-out** order: the most recently registered action runs first. Once that action has been consumed, Vitest falls back to the previous one. Use the `times` option to limit how many calls an action handles before falling through to the next action. An action with no `times` limit runs indefinitely.

Because actions are evaluated in reverse registration order, indefinite actions should be registered first so that later finite actions can temporarily override them.

```ts
import { test, vi } from 'vitest'
import { readConfig } from './config.ts'

test('retries after an initial failure', async () => {
  const fetchInstance = vi.fn<(url: string) => Promise<unknown>>()

  vi.when(fetchInstance)
    .calledWith('/data/config.json')
    .thenResolve(new Response('{ "debug": true }'))
    // ↳ indefinite fallback
    .thenReject(new Error('network error'), { times: 1 })
    // ↳ applied first and consumed after one call

  await expect(readConfig(fetchInstance)).resolves.toEqual({ debug: true })

  expect(fetchInstance).toHaveBeenCalledTimes(2)
})
```

For convenience, `then*Once` shorthands are available and equivalent to `{ times: 1 }`: `thenReturnOnce`, `thenResolveOnce`, `thenThrowOnce`, `thenRejectOnce`.

## Asymmetric matchers

`calledWith` supports [asymmetric matchers](/guide/learn/matchers#asymmetric-matchers). This is useful when you care about the shape or type of an argument rather than its exact value:

```ts
test('sends email to each recipient', () => {
  vi.when(sendEmail)
    .calledWith(expect.stringContaining('@'))
    .thenReturn({ ok: true, message: 'sent via external relay' })
})
```

Behaviors, unlike actions, are matched in **first-in-first-out** order. The first behavior whose arguments match the call wins, just like a chain of `if/else` statements. Specific matchers must therefore be registered before broad ones.

```ts
test('sends email to each recipient', () => {
  vi.when(sendEmail)
    .calledWith(expect.stringContaining('@internal.example.com'))
    .thenReturn({ ok: true, message: 'sent via internal relay' })
    .calledWith(expect.stringContaining('@'))
    .thenReturn({ ok: true, message: 'sent via external relay' })
})
```

::: warning Behavior Merging
When registering a new behavior, Vitest checks existing behaviors in registration order. If the new arguments already match an existing behavior, the new action is merged into that behavior instead of creating a new one.

This is especially important with broad asymmetric matchers:

```ts
vi.when(getRole)
  .calledWith(expect.any(String))
  .thenReturn('user')
  .calledWith('admin@example.com')
  .thenReturnOnce('admin')
```

Because the second registration is merged into the existing behavior, the `'admin'` action is not scoped to `'admin@example.com'`. Instead, it becomes the next action for the entire `expect.any(String)` behavior. The resulting behavior acts as if it had been written like this:

```ts
vi.when(getRole)
  .calledWith(expect.any(String))
  .thenReturn('user')
  .thenReturnOnce('admin')
```

As a result, the first call with any string returns `'admin'`, while later calls return `'user'`:

```ts
expect(getRole('user@example.com')).toBe('admin')
expect(getRole('user@example.com')).toBe('user')
```

:::

## Handling unmatched calls

By default, unmatched calls fall through to the spy's normal behavior, including any queued `*Once` implementations, its configured mock implementation, or the original method if it was created with `vi.spyOn`. An empty `vi.fn()` returns `undefined`.

Matching conditional behaviors do not consume the spy's queued implementations.

There are three ways to handle this differently:

1. [throwing an error](#onunmatched-throw);
2. [running a custom function](#onunmatched-fn);
3. [using asymmetric matchers as catch-all behaviors](#asymmetric-matcher-as-catch-all).

### `onUnmatched: 'throw'`

Pass `{ onUnmatched: 'throw' }` to throw whenever no registered behavior applies to the call, including when matching behaviors have run out of actions:

```ts
vi.when(db.findById, { onUnmatched: 'throw' })
  .calledWith(1)
  .thenResolve({ id: 1, name: 'Ella' })

await expect(db.findById(1)).resolves.toMatchObject({ name: 'Ella' })
expect(() => db.findById(3)).toThrow(
  'vi.when: no behavior defined when called with [3]',
)
```

The error message includes the unmatched arguments. The error type and message are fixed and cannot be customized.

### `onUnmatched: fn`

Pass a function to handle unmatched calls with custom logic, for example when a shared mock needs a different fallback per test.

```ts
const db = { findById: vi.fn<FindById>() }

test('returns a placeholder for unknown ids', async () => {
  vi.when(
    db.findById,
    { onUnmatched: id => Promise.resolve({ id, name: `User ${id}` }) }
  )
    .calledWith(1)
    .thenResolve({ id: 1, name: 'Ella' })

  await expect(db.findById(1)).resolves.toMatchObject({ name: 'Ella' })
  await expect(db.findById(42)).resolves.toMatchObject({ name: 'User 42' })
})
```

The function receives the same arguments and `this` value as the spy, and its return value becomes the spy's result. If it throws or returns a rejected promise, that error propagates to the caller.

### Asymmetric matcher as catch-all

Registering a broad `calledWith` last acts as a fallback for calls that do not match any earlier, more specific behavior. The fallback behavior can return a specific value, resolve or reject a promise, or throw a typed error.

```ts
vi.when(db.findById)
  .calledWith(1)
  .thenResolve({ id: 1, name: 'Ella' })
  .calledWith(2)
  .thenResolve({ id: 2, name: 'Gracie' })
  .calledWith(expect.any(Number))
  .thenReject(new Error('user not found'))
```

## Stacking chains

Multiple `vi.when` chains can be registered on the same spy. Unlike behaviors within a chain, which are matched in registration order, chains are evaluated in reverse registration order: the most recently registered chain is checked first.

If no behavior applies and `onUnmatched` is set to `'passthrough'` (the default), Vitest checks the next older chain. If none of the chains handle the call, the spy falls through to its normal behavior.

```ts
const spy = vi.fn((_key: string) => 'default')

vi.when(spy)
  .calledWith('theme')
  .thenReturn('light')
  .calledWith('language')
  .thenReturn('en')

vi.when(spy)
  .calledWith('theme')
  .thenReturnOnce('dark')

expect(spy('language')).toBe('en')
expect(spy('theme')).toBe('dark')
expect(spy('theme')).toBe('light')
expect(spy('unknown')).toBe('default')
```

Each chain maintains its own consumption and exhaustion state. A behavior shadowed by a newer chain is not consumed.

::: warning Unmatched Call Precedence
The `onUnmatched` option applies to each chain individually. If a newer chain has a custom `onUnmatched` function or is configured to throw, it handles the unmatched call instead of delegating to older chains.
:::

## Asserting that all behaviors were called

To check that all registered behaviors were actually matched and their actions consumed, the object returned by `vi.when` supports the [`toHaveBeenExhausted`](/api/expect#tohavebeenexhausted) assertion:

```ts
test('loads both users', async () => {
  const db = { findById: vi.fn<FindById>() }

  const w = vi.when(db.findById)
    .calledWith(1)
    .thenResolveOnce({ id: 1, name: 'Ella' })
    .calledWith(2)
    .thenResolveOnce({ id: 2, name: 'Gracie' })

  await loadDashboard(db)

  expect(w).toHaveBeenExhausted()
})
```

In this example, if `loadDashboard` only calls `findById(1)`, the test fails with a message listing the behaviors that were never matched:

```
AssertionError: expected all behaviors to have been exhausted, but some remain:

  calledWith(2)
    ✗ thenResolve({ id: 2, name: 'Gracie' }, { times: 1 })  1 remaining (out of 1)
```

::: warning Caveat
A `vi.when` chain with no behaviors is never considered exhausted. The same applies to a bare `.calledWith()` with no `then*` action attached. Both will always cause `toHaveBeenExhausted` to fail.

Indefinite actions (no `times` limit) satisfy exhaustion checks after being used at least once. The actions keep responding after that, but the assertion is satisfied.
:::

## Automatic cleanup with `using`

`vi.when` supports the [Explicit Resource Management](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Resource_management) protocol.

Declare the chain with `using` to remove its behaviors when execution leaves the block. Disposing of a chain does not reset the spy, clear its call history, restore a previous implementation, or remove behaviors registered by other chains.

This also makes it possible to temporarily override behaviors registered by another `vi.when` chain without having to recreate them afterwards.

```ts
const spy = vi.fn((_key: string) => 'default')

vi.when(spy)
  .calledWith('theme')
  .thenReturn('light')

expect(spy('theme')).toBe('light')

{
  using w = vi.when(spy)
    .calledWith('theme')
    .thenReturn('dark')

  expect(spy('theme')).toBe('dark')
}

expect(spy('theme')).toBe('light')
```

## See also

- [`vi.when`](/api/vi#vi-when)
- [`toHaveBeenExhausted`](/api/expect#tohavebeenexhausted)
- [`vi.isWhenChain`](/api/vi#vi-iswhenchain)
- [Auto-Cleanup with `using`](/guide/recipes/explicit-resources)
