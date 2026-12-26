import type { TestCase } from 'vitest/node'
import { expect, test } from 'vitest'
import { runInlineTests } from '../../test-utils'

test('only runs .only tests across files', async () => {
  const { buildTree, stderr } = await runInlineTests(
    {
      'a.test.js': `
      import { test } from 'vitest'
      test('test 1', { meta: { ran: true } }, () => {})
      test('test 2', { meta: { ran: true } }, () => {})
    `,
      'b.test.js': `
      import { test } from 'vitest'
      test('test 3', { meta: { ran: true } }, () => {})
      test.only('test 4', { meta: { ran: true } }, () => {})
    `,
    },
    {
      preParse: true,
      allowOnly: true,
    },
  )

  expect(stderr).toBe('')
  expect(buildTree((t) => ({ state: t.result().state, meta: t.meta() }))).toMatchInlineSnapshot(`
    {
      "a.test.js": {
        "test 1": {
          "meta": {},
          "state": "skipped",
        },
        "test 2": {
          "meta": {},
          "state": "skipped",
        },
      },
      "b.test.js": {
        "test 3": {
          "meta": {
            "ran": true,
          },
          "state": "skipped",
        },
        "test 4": {
          "meta": {
            "ran": true,
          },
          "state": "passed",
        },
      },
    }
  `)
})

test('runs all tests when no .only is present', async () => {
  const { buildTree, stderr } = await runInlineTests(
    {
      'a.test.js': `
      import { test } from 'vitest'
      test('test 1', { meta: { ran: true } }, () => {})
    `,
      'b.test.js': `
      import { test } from 'vitest'
      test('test 2', { meta: { ran: true } }, () => {})
    `,
    },
    {
      preParse: true,
    },
  )

  expect(stderr).toBe('')
  expect(buildTree((t) => ({ state: t.result().state, meta: t.meta() }))).toMatchInlineSnapshot(`
    {
      "a.test.js": {
        "test 1": {
          "meta": {
            "ran": true,
          },
          "state": "passed",
        },
      },
      "b.test.js": {
        "test 2": {
          "meta": {
            "ran": true,
          },
          "state": "passed",
        },
      },
    }
  `)
})

test('filters tests by testNamePattern', async () => {
  const { buildTree, stderr } = await runInlineTests(
    {
      'a.test.js': `
      import { test } from 'vitest'
      test('hello world', { meta: { ran: true } }, () => {})
      test('foo bar', { meta: { ran: true } }, () => {})
    `,
      'b.test.js': `
      import { test } from 'vitest'
      test('another foo', { meta: { ran: true } }, () => {})
      test('unrelated', { meta: { ran: true } }, () => {})
    `,
    },
    {
      preParse: true,
      testNamePattern: 'foo',
    },
  )

  expect(stderr).toBe('')
  expect(buildTree((t) => ({ state: t.result().state, meta: t.meta() }))).toMatchInlineSnapshot(`
    {
      "a.test.js": {
        "foo bar": {
          "meta": {
            "ran": true,
          },
          "state": "passed",
        },
        "hello world": {
          "meta": {
            "ran": true,
          },
          "state": "skipped",
        },
      },
      "b.test.js": {
        "another foo": {
          "meta": {
            "ran": true,
          },
          "state": "passed",
        },
        "unrelated": {
          "meta": {
            "ran": true,
          },
          "state": "skipped",
        },
      },
    }
  `)
})

test('does not execute files where all tests are filtered by testNamePattern', async () => {
  const { buildTree, stderr } = await runInlineTests(
    {
      'a.test.js': `
      import { test } from 'vitest'
      test('hello world', { meta: { ran: true } }, () => {})
    `,
      'b.test.js': `
      import { test } from 'vitest'
      test('foo bar', { meta: { ran: true } }, () => {})
    `,
    },
    {
      preParse: true,
      testNamePattern: 'foo',
    },
  )

  expect(stderr).toBe('')
  expect(buildTree((t: TestCase) => ({ state: t.result().state, meta: t.meta() })))
    .toMatchInlineSnapshot(`
    {
      "a.test.js": {
        "hello world": {
          "meta": {},
          "state": "skipped",
        },
      },
      "b.test.js": {
        "foo bar": {
          "meta": {
            "ran": true,
          },
          "state": "passed",
        },
      },
    }
  `)
})

test('filters tests by tagsFilter', async () => {
  const { buildTree, stderr } = await runInlineTests(
    {
      'a.test.js': `
      import { test } from 'vitest'
      test('unit test', { tags: ['unit'], meta: { ran: true } }, () => {})
      test('e2e test', { tags: ['e2e'], meta: { ran: true } }, () => {})
    `,
      'b.test.js': `
      import { test } from 'vitest'
      test('another unit', { tags: ['unit'], meta: { ran: true } }, () => {})
      test('integration', { tags: ['integration'], meta: { ran: true } }, () => {})
    `,
    },
    {
      preParse: true,
      tags: [{ name: 'unit' }, { name: 'e2e' }, { name: 'integration' }],
      tagsFilter: ['unit'],
    },
  )

  expect(stderr).toBe('')
  expect(buildTree((t) => ({ state: t.result().state, meta: t.meta() }))).toMatchInlineSnapshot(`
    {
      "a.test.js": {
        "e2e test": {
          "meta": {
            "ran": true,
          },
          "state": "skipped",
        },
        "unit test": {
          "meta": {
            "ran": true,
          },
          "state": "passed",
        },
      },
      "b.test.js": {
        "another unit": {
          "meta": {
            "ran": true,
          },
          "state": "passed",
        },
        "integration": {
          "meta": {
            "ran": true,
          },
          "state": "skipped",
        },
      },
    }
  `)
})

test('does not execute files where all tests are filtered by tagsFilter', async () => {
  const { buildTree, stderr } = await runInlineTests(
    {
      'a.test.js': `
      import { test } from 'vitest'
      test('e2e test', { tags: ['e2e'], meta: { ran: true } }, () => {})
    `,
      'b.test.js': `
      import { test } from 'vitest'
      test('unit test', { tags: ['unit'], meta: { ran: true } }, () => {})
    `,
    },
    {
      preParse: true,
      tags: [{ name: 'unit' }, { name: 'e2e' }],
      tagsFilter: ['unit'],
    },
  )

  expect(stderr).toBe('')
  expect(buildTree((t) => ({ state: t.result().state, meta: t.meta() }))).toMatchInlineSnapshot(`
    {
      "a.test.js": {
        "e2e test": {
          "meta": {},
          "state": "skipped",
        },
      },
      "b.test.js": {
        "unit test": {
          "meta": {
            "ran": true,
          },
          "state": "passed",
        },
      },
    }
  `)
})

test('filters tests by testLines', async () => {
  const { fs, ctx, buildTree } = await runInlineTests(
    {
      // line 1: import
      // line 2: test 1
      // line 3: test 2
      'a.test.js': `import { test } from 'vitest'
test('test 1', { meta: { ran: true } }, () => {})
test('test 2', { meta: { ran: true } }, () => {})
`,
      'b.test.js': `import { test } from 'vitest'
test('test 3', { meta: { ran: true } }, () => {})
test('test 4', { meta: { ran: true } }, () => {})
`,
    },
    {
      preParse: true,
      includeTaskLocation: true,
      standalone: true,
      watch: true,
    },
  )

  const vitest = ctx!
  const project = vitest.getRootProject()
  const specifications = [
    project.createSpecification(fs.resolveFile('./a.test.js'), { testLines: [3] }),
    project.createSpecification(fs.resolveFile('./b.test.js')),
  ]

  await vitest.parseSpecifications(specifications)

  expect(buildTree((t) => t.task.mode)).toMatchInlineSnapshot(`
    {
      "a.test.js": {
        "test 1": "skip",
        "test 2": "run",
      },
      "b.test.js": {
        "test 3": "run",
        "test 4": "run",
      },
    }
  `)
})

test('handles describe.only across files', async () => {
  const { buildTree, stderr } = await runInlineTests(
    {
      'a.test.js': `
      import { describe, test } from 'vitest'
      describe('suite a', () => {
        test('test 1', { meta: { ran: true } }, () => {})
      })
    `,
      'b.test.js': `
      import { describe, test } from 'vitest'
      describe.only('suite b', () => {
        test('test 2', { meta: { ran: true } }, () => {})
      })
    `,
    },
    {
      preParse: true,
      allowOnly: true,
    },
  )

  expect(stderr).toBe('')
  expect(buildTree((t: TestCase) => ({ state: t.result().state, meta: t.meta() })))
    .toMatchInlineSnapshot(`
    {
      "a.test.js": {
        "suite a": {
          "test 1": {
            "meta": {},
            "state": "skipped",
          },
        },
      },
      "b.test.js": {
        "suite b": {
          "test 2": {
            "meta": {
              "ran": true,
            },
            "state": "passed",
          },
        },
      },
    }
  `)
})

test('keeps one test module per file', async () => {
  const { results, stderr } = await runInlineTests(
    {
      'a.test.js': `
      import { test } from 'vitest'
      test('test 1', () => {})
    `,
      'b.test.js': `
      import { test } from 'vitest'
      test('test 2', () => {})
    `,
    },
    {
      preParse: true,
    },
  )

  expect(stderr).toBe('')
  expect(
    results.map((testModule) => `${testModule.relativeModuleId}: ${testModule.state()}`).sort(),
  ).toMatchInlineSnapshot(`
      [
        "a.test.js: passed",
        "b.test.js: passed",
      ]
    `)
})

test('deprecated experimental.preParse still applies .only across files', async () => {
  const { testTree, stderr } = await runInlineTests(
    {
      'a.test.js': `
      import { test } from 'vitest'
      test('test 1', () => {})
    `,
      'b.test.js': `
      import { test } from 'vitest'
      test.only('test 2', () => {})
    `,
    },
    {
      experimental: { preParse: true },
      allowOnly: true,
    },
  )

  expect(stderr).toMatchInlineSnapshot(`
    " DEPRECATED  \`experimental.preParse\` is deprecated. Use the top-level \`preParse\` option instead.
    "
  `)
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "a.test.js": {
        "test 1": "skipped",
      },
      "b.test.js": {
        "test 2": "passed",
      },
    }
  `)
})

test('evaluates skipIf and runIf conditions at runtime', async () => {
  const { testTree, stderr } = await runInlineTests(
    {
      'skip-if.test.js': `
      import { describe, test } from 'vitest'
      describe.skipIf(false)('suite runs', () => {
        test('test 1', () => {})
      })
      describe.skipIf(true)('suite skips', () => {
        test('test 2', () => {})
      })
    `,
      'run-if.test.js': `
      import { test } from 'vitest'
      test.runIf(true)('runs', () => {})
      test.runIf(false)('skips', () => {})
    `,
      'override.test.js': `
      import { test } from 'vitest'
      test.skip.skipIf(false)('runs', () => {})
    `,
      'skip.test.js': `
      import { test } from 'vitest'
      test.skipIf(false).skip('skips', () => {})
    `,
    },
    {
      preParse: true,
    },
  )

  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "override.test.js": {
        "runs": "passed",
      },
      "run-if.test.js": {
        "runs": "passed",
        "skips": "skipped",
      },
      "skip-if.test.js": {
        "suite runs": {
          "test 1": "passed",
        },
        "suite skips": {
          "test 2": "skipped",
        },
      },
      "skip.test.js": {
        "skips": "skipped",
      },
    }
  `)
})

test('applies .only combined with skipIf across files', async () => {
  const { testTree, stderr } = await runInlineTests(
    {
      'a.test.js': `
      import { test } from 'vitest'
      test('test 1', () => {})
    `,
      'b.test.js': `
      import { test } from 'vitest'
      test.only.skipIf(false)('test 2', () => {})
    `,
    },
    {
      preParse: true,
      allowOnly: true,
    },
  )

  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "a.test.js": {
        "test 1": "skipped",
      },
      "b.test.js": {
        "test 2": "passed",
      },
    }
  `)
})
