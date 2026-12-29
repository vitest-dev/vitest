import { expect, test } from 'vitest'
import { runVitest, runVitestCli } from '../../test-utils'

test('with color', async () => {
  const { stdout } = await runVitest(
    {
      root: 'fixtures/console-color',
      env: {
        CI: '1',
        FORCE_COLOR: '1',
        NO_COLOR: undefined,
        GITHUB_ACTIONS: undefined,
      },
    },
    [],
    { preserveAnsi: true },
  )

  expect(stdout).toContain('\x1B[33mtrue\x1B[39m\n')
})

test('without color', async () => {
  const { stdout } = await runVitest(
    {
      root: 'fixtures/console-color',
      env: {
        CI: '1',
        FORCE_COLOR: undefined,
        NO_COLOR: '1',
        GITHUB_ACTIONS: undefined,
      },
    },
    [],
    { preserveAnsi: true },
  )

  expect(stdout).toContain('true\n')
  expect(stdout).not.toContain('\x1B[33mtrue\x1B[39m\n')
})

test('agent', async () => {
  // Agent check is done on module import, so new process is needed
  const { stdout } = await runVitestCli(
    {
      preserveAnsi: true,
      nodeOptions: { env: { AI_AGENT: 'copilot', VITEST_NO_AGENT: '' } },
    },
    '--root',
    'fixtures/console-color',
    '--reporter',
    'default',
  )

  expect.soft(stdout).toContain('true\n')
  expect.soft(stdout).not.toContain('\x1B[33mtrue\x1B[39m\n')

  expect.soft(stdout).toContain(' RUN')
  expect.soft(stdout).not.toContain('\x1B[46m RUN')
})

test('agent with FORCE_COLOR=1', async () => {
  // FORCE_COLOR opts back into colours even when isAgent is detected, both in the CLI process and in workers
  const { stdout } = await runVitestCli(
    {
      preserveAnsi: true,
      nodeOptions: { env: { AI_AGENT: 'copilot', FORCE_COLOR: '1', VITEST_NO_AGENT: '' } },
    },
    '--root',
    'fixtures/console-color',
    '--reporter',
    'default',
  )

  expect.soft(stdout).toContain('\x1B[33mtrue\x1B[39m\n')
  expect.soft(stdout).toContain('\x1B[46m RUN')
})

test('agent with VITEST_NO_AGENT=1', async () => {
  // the agent reporter hides logs of passing tests, the default reporter prints them
  const { stdout } = await runVitestCli(
    {
      nodeOptions: { env: { AI_AGENT: 'copilot', VITEST_NO_AGENT: '1' } },
    },
    '--root',
    'fixtures/console-color',
  )

  expect(stdout).toContain('stdout | basic.test.ts > console color\ntrue\n')
})

test.skipIf(process.platform === 'win32')(
  'without color, forks pool in non-TTY parent',
  async () => {
    const { stdout } = await runVitest(
      {
        root: 'fixtures/console-color',
        env: {
          CI: undefined,
          FORCE_COLOR: undefined,
          NO_COLOR: undefined,
          GITHUB_ACTIONS: undefined,

          // Overrides current process's value, since we are running Vitest in Vitest here
          // By default, tinyrainbow doesn't check isatty since version 3, but
          // FORCE_TTY=false will make the check `false`
          FORCE_TTY: 'false',
        },
      },
      [],
      { preserveAnsi: true },
    )

    expect(stdout).toContain('true\n')
    expect(stdout).not.toContain('\x1B[33mtrue\x1B[39m\n')
  },
)

test('with color, forks pool in TTY parent', async () => {
  const { stdout } = await runVitest(
    {
      root: 'fixtures/console-color',
      env: {
        CI: undefined,
        FORCE_COLOR: undefined,
        NO_COLOR: undefined,
        GITHUB_ACTIONS: undefined,
      },
    },
    [],
    { preserveAnsi: true },
  )

  expect(stdout).toContain('\x1B[33mtrue\x1B[39m\n')
})
