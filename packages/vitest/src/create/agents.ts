import { existsSync, realpathSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { detectPackageManager } from '@antfu/install-pkg'
import c from 'tinyrainbow'

// oxlint-disable-next-line no-console
const log = console.log

const BEGIN = '<!-- BEGIN:vitest -->'
const END = '<!-- END:vitest -->'
const GUIDE = 'node_modules/vitest/agents-guide.md'

export async function create(root: string): Promise<void> {
  const agentsPath = resolve(root, 'AGENTS.md')
  const content = existsSync(agentsPath) ? await readFile(agentsPath, 'utf-8') : ''
  const updated = insertBlock(content, await createBlock(root))

  if (updated === content) {
    log(c.green('✔'), c.bold('AGENTS.md'), 'is up to date.')
  } else {
    await writeFile(agentsPath, updated)
    log(c.green('✔'), content ? 'Updated' : 'Created', c.bold('AGENTS.md'))
  }

  await importInClaude(root, agentsPath)

  log(c.dim('  Run this command again after you update Vitest.'))
}

async function createBlock(root: string): Promise<string> {
  const vitest = getExecCommand(await detectPackageManager(root))
  // in a monorepo, Vitest can be installed only in the packages
  const guide = existsSync(resolve(root, GUIDE))
    ? `\`${GUIDE}\``
    : '`agents-guide.md` in the installed `vitest` package'
  return `${BEGIN}

## Vitest

- \`${vitest} run <test file>\` runs tests once
- \`${vitest} run --since-last-run\` runs only the tests that changed or failed since the last run, use it after every edit
- \`${vitest} run --preParse -t "<name>"\` runs tests with a matching name
- \`${vitest} related <source file> --run\` runs the tests that import a file
- \`${vitest} explain <file>\` shows what a file loads, why it is slow and why an import or a mock doesn't work

The report is already short: it shows only failed tests and the summary, so don't cut it with \`tail\` or \`grep\`.

Read ${guide} before you write or debug tests. It matches the installed version of Vitest.

${END}`
}

function getExecCommand(packageManager: string | null): string {
  switch (packageManager?.split('@')[0]) {
    case 'pnpm':
      return 'pnpm vitest'
    case 'yarn':
      return 'yarn vitest'
    case 'bun':
      return 'bunx vitest'
    default:
      return 'npx vitest'
  }
}

function insertBlock(content: string, block: string): string {
  const newLine = content.includes('\r\n') ? '\r\n' : '\n'
  block = block.replaceAll('\n', newLine)

  const begin = content.indexOf(BEGIN)
  const end = content.indexOf(END)
  if (begin === -1 && end === -1) {
    const text = content.trimEnd()
    return `${text}${text && newLine + newLine}${block}${newLine}`
  }
  if (begin === -1 || end < begin) {
    throw new Error(
      `AGENTS.md has to contain both "${BEGIN}" and "${END}", in this order. Fix or remove them, and run the command again.`,
    )
  }
  return content.slice(0, begin) + block + content.slice(end + END.length)
}

// Claude Code reads only CLAUDE.md
async function importInClaude(root: string, agentsPath: string): Promise<void> {
  const claudePath = resolve(root, 'CLAUDE.md')
  if (!existsSync(claudePath) || realpathSync(claudePath) === realpathSync(agentsPath)) {
    return
  }
  const content = await readFile(claudePath, 'utf-8')
  if (content.includes('AGENTS.md')) {
    return
  }
  const newLine = content.includes('\r\n') ? '\r\n' : '\n'
  const text = content.trimEnd()
  await writeFile(claudePath, `${text}${text && newLine + newLine}@AGENTS.md${newLine}`)
  log(c.green('✔'), 'Imported', c.bold('AGENTS.md'), 'in', c.bold('CLAUDE.md'))
}
