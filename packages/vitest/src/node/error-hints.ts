import type { TestError } from '@vitest/utils'
import type { TestProject } from './project'
import { readdirSync, readFileSync } from 'node:fs'
import { cleanUrl } from '@vitest/utils/helpers'
import { basename, dirname, extname, relative, resolve } from 'pathe'
import { getStaticMocks } from './environments/staticMocks'
import { findMockCall } from './explain/utils'

// WebKit has its own message
const UNDEFINED_VARIABLE_RE = /^(?:Can't find variable: (\w+)|(\w+) is not defined)$/
const MISSING_ALIAS_RE = /^Cannot find package '([@~]\/[^']*)'/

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

export function getErrorHint(error: TestError, { config }: TestProject): string | undefined {
  // an unhandled error can be thrown after the environment is removed
  if (typeof error.message !== 'string' || 'VITEST_TEST_PATH' in error) {
    return
  }

  const alias = error.message.match(MISSING_ALIAS_RE)?.[1]
  if (alias) {
    return `"${alias.slice(0, 2)}" is usually an alias, not a package. Define it in \`resolve.alias\`: https://vitest.dev/config/alias`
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
