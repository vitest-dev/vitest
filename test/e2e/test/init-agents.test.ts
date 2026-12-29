import type { TestFsStructure } from '#test-utils'
import { existsSync, readFileSync, symlinkSync } from 'node:fs'
import { expect, onTestFinished, test } from 'vitest'
import { parseCLI } from 'vitest/node'
import { runVitestCli, useFS } from '#test-utils'

let id = 0

function createProject(structure: TestFsStructure, lockfile = 'package-lock.json') {
  const root = `${process.cwd()}/vitest-test-init-agents-${process.pid}-${id++}`
  useFS(root, { [lockfile]: '{}', ...structure }, false)
  return {
    root,
    read: (file: string) => readFileSync(`${root}/${file}`, 'utf-8'),
    init: () => runVitestCli({ nodeOptions: { cwd: root } }, 'init', 'agents'),
  }
}

test('creates AGENTS.md', async () => {
  const project = createProject({ 'node_modules/vitest/agents-guide.md': '' })
  const { stdout, stderr, exitCode } = await project.init()
  expect(stderr).toBe('')
  expect(exitCode).toBe(0)
  expect(stdout).toMatchInlineSnapshot(`
    "✔ Created AGENTS.md
      Run this command again after you update Vitest.
    "
  `)
  expect(project.read('AGENTS.md')).toMatchInlineSnapshot(`
    "<!-- BEGIN:vitest -->

    ## Vitest

    - \`npx vitest run <test file>\` runs tests once
    - \`npx vitest run --since-last-run\` runs only the tests that changed or failed since the last run, use it after every edit
    - \`npx vitest run --preParse -t "<name>"\` runs tests with a matching name
    - \`npx vitest related <source file> --run\` runs the tests that import a file
    - \`npx vitest explain <file>\` shows what a file loads, why it is slow and why an import or a mock doesn't work

    The report is already short: it shows only failed tests and the summary, so don't cut it with \`tail\` or \`grep\`.

    Read \`node_modules/vitest/agents-guide.md\` before you write or debug tests. It matches the installed version of Vitest.

    <!-- END:vitest -->
    "
  `)
  expect(existsSync(`${project.root}/CLAUDE.md`)).toBe(false)
})

test('keeps the rest of the file and updates only the block', async () => {
  const project = createProject({
    'AGENTS.md':
      '# My project\n\nMy rules\n\n<!-- BEGIN:vitest -->old<!-- END:vitest -->\n\nMore rules\n',
  })
  const { stdout } = await project.init()
  expect(stdout).toContain('Updated AGENTS.md')
  const content = project.read('AGENTS.md')
  expect(content).toMatch(/^# My project\n\nMy rules\n\n<!-- BEGIN:vitest -->\n/)
  expect(content).toMatch(/\n<!-- END:vitest -->\n\nMore rules\n$/)
  expect(content).not.toContain('old')

  const second = await project.init()
  expect(second.stdout).toContain('AGENTS.md is up to date')
  expect(project.read('AGENTS.md')).toBe(content)
})

test('adds the block to the end of the file with the same line endings', async () => {
  const project = createProject({ 'AGENTS.md': '# My project\r\n' })
  await project.init()
  const content = project.read('AGENTS.md')
  expect(content).toMatch(/^# My project\r\n\r\n<!-- BEGIN:vitest -->\r\n/)
  expect(content.replaceAll('\r\n', '')).not.toContain('\n')
})

test('does not change the file if the block is broken', async () => {
  const content = '# My project\n<!-- BEGIN:vitest -->\nMy rules\n'
  const project = createProject({ 'AGENTS.md': content })
  const { stderr, exitCode } = await project.init()
  expect(exitCode).toBe(1)
  expect(stderr).toContain('AGENTS.md has to contain both')
  expect(project.read('AGENTS.md')).toBe(content)
})

test('imports AGENTS.md in CLAUDE.md once', async () => {
  const project = createProject({ 'CLAUDE.md': '# Claude\n' })
  await project.init()
  expect(project.read('CLAUDE.md')).toBe('# Claude\n\n@AGENTS.md\n')
  await project.init()
  expect(project.read('CLAUDE.md')).toBe('# Claude\n\n@AGENTS.md\n')
})

// creating a symlink requires additional permissions on Windows
test.skipIf(process.platform === 'win32')('supports CLAUDE.md as a symlink', async () => {
  const project = createProject({ 'AGENTS.md': '# My project\n' })
  symlinkSync('AGENTS.md', `${project.root}/CLAUDE.md`)
  await project.init()
  expect(project.read('AGENTS.md')).not.toContain('@AGENTS.md')
})

test('uses the package manager of the project', async () => {
  const project = createProject({}, 'pnpm-lock.yaml')
  await project.init()
  expect(project.read('AGENTS.md')).toContain('`pnpm vitest run <test file>`')
})

test('reports an unknown name', async () => {
  const { stderr, exitCode } = await runVitestCli('init', 'unknown')
  expect(exitCode).toBe(1)
  expect(stderr).toContain('Only "browser" and "agents" are supported')
})

const guide = readFileSync(
  new URL('../../../packages/vitest/agents-guide.md', import.meta.url),
  'utf-8',
)

test('every command in the guide is valid', () => {
  const { exitCode } = process
  onTestFinished(() => {
    process.exitCode = exitCode
  })
  const commands = guide.match(/^vitest .*?(?=\s+#|$)/gm)!
  expect(commands.length).toBeGreaterThan(10)
  for (const command of commands) {
    expect(() => parseCLI(command), command).not.toThrow()
  }
})

test('every page in the guide exists', () => {
  const pages = Array.from(guide.matchAll(/https:\/\/vitest\.dev\/(\S+\.md)/g), ([, page]) => page)
  expect(pages.length).toBeGreaterThan(5)
  for (const page of pages) {
    // `guide/index.md` is served as `guide.md`
    const files = [page, page.replace(/\.md$/, '/index.md')]
    const exists = files.some((file) =>
      existsSync(new URL(`../../../docs/${file}`, import.meta.url)),
    )
    expect(exists && !page.endsWith('index.md'), page).toBe(true)
  }
})
