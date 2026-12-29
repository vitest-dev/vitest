import type { TestError } from '@vitest/utils'
import type { TestProject } from './project'
import { readdirSync, readFileSync } from 'node:fs'
import { cleanUrl } from '@vitest/utils/helpers'
import { basename, dirname, extname, join, normalize, relative, resolve } from 'pathe'
import { version as viteVersion } from 'vite'
import { getStaticMocks } from './environments/staticMocks'
import { findMockCall, getPackage } from './explain/utils'

// WebKit has its own message
const UNDEFINED_VARIABLE_RE = /^(?:Can't find variable: (\w+)|(\w+) is not defined)$/
// Node.js and Vite have different messages for the same problem
const UNRESOLVED_IMPORT_RE =
  /^(?:Cannot find package '([^']+)' imported from|Failed to resolve import "([^"]+)" from)/
const UNKNOWN_EXTENSION_RE = /^Unknown file extension "[^"]*" for (.+)/
const INVALID_NODE_IMPORT_RE =
  /^(?:Cannot find module|Directory import) '([^']+)' (?:is not supported resolving ES modules )?imported from (.+)/
const INVALID_MATCHER_RE = /^Invalid Chai property: (\w+)/

const jestDomMatchers = new Set([
  'toBeChecked',
  'toBeDisabled',
  'toBeEmptyDOMElement',
  'toBeEnabled',
  'toBeInTheDocument',
  'toBeInvalid',
  'toBePartiallyChecked',
  'toBeRequired',
  'toBeValid',
  'toBeVisible',
  'toContainElement',
  'toContainHTML',
  'toHaveAccessibleDescription',
  'toHaveAccessibleErrorMessage',
  'toHaveAccessibleName',
  'toHaveAttribute',
  'toHaveClass',
  'toHaveDisplayValue',
  'toHaveErrorMessage',
  'toHaveFocus',
  'toHaveFormValues',
  'toHaveRole',
  'toHaveSelection',
  'toHaveStyle',
  'toHaveTextContent',
  'toHaveValue',
])

const testApi = new Set([
  'describe',
  'suite',
  'it',
  'test',
  'expect',
  'vi',
  'beforeAll',
  'beforeEach',
  'afterAll',
  'afterEach',
])
const domGlobals = new Set([
  'document',
  'window',
  'localStorage',
  'sessionStorage',
  'HTMLElement',
  'Element',
  'DOMParser',
  'MutationObserver',
])
const environmentsWithoutDom = new Set(['node', 'edge-runtime'])

export function getErrorHint(error: TestError, project: TestProject): string | undefined {
  const { config } = project
  // an unhandled error can be thrown after the environment is removed
  if (typeof error.message !== 'string' || 'VITEST_TEST_PATH' in error) {
    return
  }

  const pendingTimers = error.VITEST_PENDING_FAKE_TIMERS
  if (typeof pendingTimers === 'number') {
    return `${pendingTimers === 1 ? '1 fake timer is' : `${pendingTimers} fake timers are`} waiting to run. Use \`await vi.runAllTimersAsync()\` or \`await vi.advanceTimersByTimeAsync(ms)\`, or real timers.`
  }

  const importHint = getImportHint(error.message, project)
  if (importHint) {
    return importHint
  }

  const matcher = error.message.match(INVALID_MATCHER_RE)?.[1]
  if (matcher && jestDomMatchers.has(matcher) && !config.browser.enabled) {
    return `\`${matcher}\` is defined by "@testing-library/jest-dom". Import "@testing-library/jest-dom/vitest" in a file from \`setupFiles\`.`
  }

  if (error.name !== 'ReferenceError') {
    return
  }
  const match = error.message.match(UNDEFINED_VARIABLE_RE)
  const name = match?.[1] ?? match?.[2]
  if (!name) {
    return
  }
  if (name === 'jest') {
    return 'Vitest has no `jest` variable, import `vi` from "vitest" instead: https://vitest.dev/guide/migration/jest'
  }
  if (testApi.has(name) && !config.globals) {
    return `Import \`${name}\` from "vitest", or set \`globals: true\` in the config to use it without an import.`
  }
  if (
    domGlobals.has(name) &&
    !config.browser.enabled &&
    environmentsWithoutDom.has(config.environment)
  ) {
    return `The "${config.environment}" environment has no DOM. Set \`environment\` to "jsdom" or "happy-dom" in the config, or add \`// @vitest-environment jsdom\` at the top of the test file.`
  }
}

function getImportHint(message: string, project: TestProject): string | undefined {
  const unresolved = message.match(UNRESOLVED_IMPORT_RE)
  const specifier = unresolved?.[1] ?? unresolved?.[2]
  if (specifier) {
    return getUnresolvedImportHint(specifier, project)
  }

  const file = message.match(UNKNOWN_EXTENSION_RE)?.[1]
  const [, imported, importer] = message.match(INVALID_NODE_IMPORT_RE) ?? []
  // Vite adds a missing extension, but it can't load a file that does not exist
  const packagePath =
    file ?? (imported && hasMatchingFile(normalize(imported)) ? importer : undefined)
  const name = packagePath && getPackage(normalize(packagePath))?.name
  if (name) {
    return `Node.js can't load "${name}" without Vite. Set \`server.deps.inline: ['${name}']\`, and add the packages that import it if the error doesn't go away: https://vitest.dev/guide/common-errors#package-fails-to-load-in-vitest-but-works-in-your-app`
  }
}

function getUnresolvedImportHint(specifier: string, project: TestProject): string | undefined {
  const { root } = project.config
  const resolveOptions: { tsconfigPaths?: boolean } = project.vite.config.resolve
  const tsconfigFix = resolveOptions.tsconfigPaths
    ? undefined
    : Number(viteVersion.split('.')[0]) >= 8
      ? 'set `resolve.tsconfigPaths: true`'
      : 'add the "vite-tsconfig-paths" plugin'

  if (/^[@~]\//.test(specifier)) {
    const define = 'define it in `resolve.alias`: https://vitest.dev/config/alias'
    const fix = tsconfigFix
      ? `If it is defined in tsconfig.json, ${tsconfigFix}. Otherwise, ${define}`
      : `D${define.slice(1)}`
    return `"${specifier.slice(0, 2)}" is usually an alias, not a package. ${fix}`
  }

  // `baseUrl` is usually the root or the source directory
  const baseDirectory = ['.', 'src'].find((directory) => {
    const path = resolve(root, directory, cleanUrl(specifier))
    return specifier.includes('/') && isInside(root, path) && hasMatchingFile(path)
  })
  if (tsconfigFix && baseDirectory) {
    const path = join(baseDirectory, specifier)
    return `"${specifier}" is resolved as a package, but ${path} exists in the project. If tsconfig.json defines \`baseUrl\`, ${tsconfigFix}. Otherwise, use a relative path.`
  }
}

function isInside(root: string, path: string): boolean {
  return !relative(root, path).startsWith('..')
}

/**
 * A mock with a wrong path does not replace the module, and the error of the test does not mention it.
 */
export function getMissingMockHints(project: TestProject, testFile: string): string[] {
  const environment = Object.values(project.vite.environments).find(
    (environment) => environment.moduleGraph.getModuleById(testFile)?.transformResult,
  )
  if (!environment) {
    return []
  }
  const { transformResult } = environment.moduleGraph.getModuleById(testFile)!
  const mocks = getStaticMocks(environment, testFile, transformResult) ?? []
  const missing = new Set(
    mocks
      .filter(({ method, specifier }) => method === 'mock' && specifier[0] === '.')
      .map(({ specifier }) => specifier)
      .filter((specifier) => !hasMatchingFile(resolve(dirname(testFile), cleanUrl(specifier)))),
  )
  if (!missing.size) {
    return []
  }

  const source = readFileSync(testFile, 'utf-8')
  const loadedFiles = Array.from(environment.moduleGraph.fileToModulesMap.keys()).filter(
    (file) => file !== testFile && !file.includes('/node_modules/'),
  )
  return Array.from(missing, (specifier) => {
    const { call, line, isImport } = findMockCall(source, specifier)
    const location = `${relative(project.config.root, testFile)}${line ? `:${line}` : ''}`
    const name = getName(specifier)
    const similar = loadedFiles.filter((file) => getName(file) === name)
    const suggested =
      similar.length === 1 ? getSpecifier(testFile, similar[0], !!extname(specifier)) : undefined

    let hint = `${call} at ${location} does not match any file.`
    if (suggested) {
      hint += ` Did you mean \`vi.mock(import('${suggested}'))\`?`
    }
    if (!isImport) {
      hint += suggested
        ? ' With `import()`, TypeScript reports wrong paths.'
        : ` Use \`vi.mock(import('./path'))\`, so TypeScript reports wrong paths.`
    }
    return hint
  })
}

// resolvers can add or replace the extension, so only the name is compared
function hasMatchingFile(path: string): boolean {
  try {
    const name = getName(path)
    return !name || readdirSync(dirname(path)).some((file) => getName(file) === name)
  } catch {
    return false
  }
}

function getName(path: string): string {
  return basename(path).split('.')[0]
}

function getSpecifier(testFile: string, file: string, withExtension: boolean): string {
  const path = relative(dirname(testFile), file)
  const specifier = withExtension ? path : path.replace(/\.[cm]?[jt]sx?$/, '')
  return specifier[0] === '.' ? specifier : `./${specifier}`
}
