import { expect, test } from 'vitest'
import { runInlineTests } from '../../test-utils'

const testFile = `
import { basename } from 'node:path'
import v8 from 'node:v8'
import vm from 'node:vm'
import { expect, inject, test } from 'vitest'

// flags are shared by the worker threads of a process, so the flag stays on
v8.setFlagsFromString('--expose-gc')
const gc = vm.runInNewContext('gc')

test('provided context of previous files is released', async () => {
  const previous = globalThis.contexts ?? []
  globalThis.contexts = [
    ...previous,
    { file: basename(expect.getState().testPath), ref: new WeakRef(inject('payload')) },
  ]
  await new Promise((resolve) => setImmediate(resolve))
  gc()
  // the module runner keeps the state of the first file in the worker
  const retained = previous.slice(1).filter(({ ref }) => ref.deref()).map(({ file }) => file)
  expect(retained).toEqual([])
  // outlive the task update throttle so the next file starts while an update is pending
  await new Promise((resolve) => setTimeout(resolve, 150))
})
`

// every file is a separate run, so one of the two workers runs at least 3 of them
test.for(['forks', 'threads'] as const)(
  'isolate:false releases the provided context of previous files in %s',
  async (pool) => {
    const { stderr, errorTree } = await runInlineTests(
      Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((name) => [`${name}.test.ts`, testFile])),
      {
        pool,
        isolate: false,
        maxWorkers: 2,
        provide: { payload: { value: 'payload' } },
      },
    )

    expect(stderr).toBe('')
    expect(errorTree()).toMatchInlineSnapshot(`
      {
        "a.test.ts": {
          "provided context of previous files is released": "passed",
        },
        "b.test.ts": {
          "provided context of previous files is released": "passed",
        },
        "c.test.ts": {
          "provided context of previous files is released": "passed",
        },
        "d.test.ts": {
          "provided context of previous files is released": "passed",
        },
        "e.test.ts": {
          "provided context of previous files is released": "passed",
        },
      }
    `)
  },
)
