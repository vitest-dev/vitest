---
title: Explaining an Async Test Failure | Recipes
description: "Find out why an async test timed out, with the trace timeline, `message`, and `vi.mark`."
---

# Explaining an Async Test Failure {#explaining-an-async-test-failure}

A test that waits on a server, a queue, or a file watcher often fails with nothing more than a timeout. The error points at the last wait, but the cause can be earlier, such as a slow setup step or a wait that passed only by luck in other runs.

When such a test fails, Vitest prints the steps that the test waited on under the error. This recipe shows how to read that timeline, and how to add your own steps to it.

## The Failure {#the-failure}

This test creates a user, waits for the database to save it, and searches for it:

```ts [src/search.test.ts]
import { expect, test, vi } from 'vitest'
import { api, db, search } from './app.js'

test('finds a new user', async () => {
  await api.post('/users', { name: 'alice' })
  await vi.waitUntil(() => db.users.findByName('alice'))
  await expect.poll(() => search.query('alice')).toHaveLength(1)
})
```

The error says that the poll gave up. The `Trace:` block under it lists the waits that ran before:

<<< ./snippets/async-failure.ansi [Output]

## Reading the Trace {#reading-the-trace}

Each row is one [`expect.poll`](/api/expect#poll), [`vi.waitFor`](/api/vi#vi-waitfor), or [`vi.waitUntil`](/api/vi#vi-waituntil) call in the failed attempt:

- `start` is the time since the attempt started. A gap before a row is time spent in code that isn't a wait. Here, the first 0.4s went to `api.post`.
- `duration` is how long the step ran. A step that ran for its whole timeout, which is 1s for `expect.poll` by default, is the one that gave up.
- `location` is the line that started the step.

So the user was saved 0.76s into the test, and the search then found nothing for a full second. The problem is between the database and the search index, not in the setup, and a longer timeout would not fix it.

Only failed attempts keep their steps, so passing tests are not slower.

## Naming the Waits {#naming-the-waits}

A test with several waits is easier to read when each wait has a name. Pass `message`:

```ts
await vi.waitUntil(() => db.users.findByName('alice'), { message: 'user saved' })
await expect.poll(() => search.query('alice'), { message: 'user indexed' }).toHaveLength(1)
```

The message names the step in the trace and prefixes the error:

<<< ./snippets/async-failure-message.ansi [Output]

## Marking Your Own Steps {#marking-your-own-steps}

The trace only knows about waits. To name the rest of the test, wrap it in [`vi.mark`](/api/vi#vi-mark):

```ts
test('finds a new user', async () => {
  await vi.mark('create user', async () => {
    await api.post('/users', { name: 'alice' })
    await vi.waitUntil(() => db.users.findByName('alice'), { message: 'user saved' })
  })
  await vi.mark('user created')
  await expect.poll(() => search.query('alice'), { message: 'user indexed' }).toHaveLength(1)
})
```

`vi.mark(name, body)` records a step that spans `body`, and nests the steps that run inside it. It returns what `body` returns. `vi.mark(name)` records the moment the test reached that line, so its duration is `-`:

<<< ./snippets/async-failure-mark.ansi [Output]

Now the gap before `user saved` belongs to a named step, and the trace shows that creating the user took 0.76s in total.

If `body` throws, the step fails and the error is rethrown, so the test stops there. This covers what other test runners call `test.step`:

```ts
test('imports a file', async () => {
  const raw = await vi.mark('download', () => storage.get(key))
  const rows = await vi.mark('parse', () => parseCsv(raw))
  await vi.mark('save', () => db.rows.insert(rows))
})
```

Use [`context.annotate`](/guide/test-annotations) for information that you want in every report. A mark only shows in the trace of a failed attempt.

## Marks in Helpers {#marks-in-helpers}

Steps are often shared between tests, so put the mark in a helper. Wrap the helper in [`vi.defineHelper`](/api/vi#vi-definehelper), so that its steps point at the test that called it rather than at the helper:

```ts [src/helpers.ts]
import { vi } from 'vitest'
import { api, db } from './app.js'

export const createUser = vi.defineHelper(async (name: string) => {
  return vi.mark(`create user ${name}`, async () => {
    const user = await api.post('/users', { name })
    await vi.waitUntil(() => db.users.findByName(name), { message: 'user saved' })
    return user
  })
})
```

```ts [src/search.test.ts]
import { expect, test } from 'vitest'
import { search } from './app.js'
import { createUser } from './helpers.js'

test('finds a new user', async () => {
  await createUser('alice')
  await expect.poll(() => search.query('alice'), { message: 'user indexed' }).toHaveLength(1)
})
```

<<< ./snippets/async-failure-helper.ansi [Output]

## Browser Mode {#browser-mode}

In browser mode, `vi.mark` is the same as [`page.mark`](/api/browser/context#mark), so a helper that uses it works in both. The marks show up in the [trace view](/guide/browser/trace-view) with the DOM snapshot of each step.

## Turning It Off {#turning-it-off}

The timeline is on by default. Turn it off with [`traceTimeline: false`](/config/tracetimeline), for example when a tool compares the full output of failed runs.
