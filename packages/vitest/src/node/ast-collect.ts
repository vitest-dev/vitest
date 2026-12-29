import type { File, Suite, Task, Test } from '../runtime/runner/types'
import type { TestError } from '../types/general'
import type { TestProject } from './project'
import type { TestCall } from './testCalls'
import { promises as fs } from 'node:fs'
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping'
import { unique } from '@vitest/utils/helpers'
import { ancestor as walkAst } from 'acorn-walk'
import { relative } from 'pathe'
import { parseAst } from 'vite'
import { validateTags } from '../runtime/runner/utils/tags'
import { createIndexLocationsMap } from '../utils/base'
import { createDebugger } from '../utils/debugger'
import {
  calculateSuiteHash,
  createFileTask as createFileTaskOriginal,
  createTaskName,
} from '../utils/tasks'
import { detectCodeBlock } from '../utils/test-helpers'
import { getTransformEnvironment } from './environments/bundledEnvironments'
import { toRollupError } from './environments/transformService'
import { getTestCall } from './testCalls'

interface ParsedFile extends File {
  start: number
  end: number
}

interface ParsedTest extends Test {
  start: number
  end: number
  dynamic: boolean
}

interface ParsedSuite extends Suite {
  start: number
  end: number
  dynamic: boolean
}

interface LocalCallDefinition extends Omit<TestCall, 'mode'> {
  mode: TestCall['mode'] | 'queued'
  task: ParsedSuite | ParsedFile | ParsedTest
}

export interface FileInformation {
  file: File
  filepath: string
  parsed: string
  map: any
  definitions: LocalCallDefinition[]
}

export interface AstCollectOptions {
  /**
   * Override the pool stored on the resulting File task. Required when
   * collecting typecheck files because the project's `config.pool` is the
   * user's runtime pool (e.g. `forks`), not the `typescript` pool that the
   * typecheck spec uses to compute its task id.
   */
  pool?: string
}

const debug = createDebugger('vitest:ast-collect-info')
const verbose = createDebugger('vitest:ast-collect-verbose')

function astParseFile(filepath: string, code: string) {
  const ast = parseAst(code)

  if (verbose) {
    verbose('Collecting', filepath, code)
  } else {
    debug?.('Collecting', filepath)
  }
  const definitions: LocalCallDefinition[] = []
  walkAst(ast as any, {
    CallExpression(node) {
      const call = getTestCall(node, code)
      if (call) {
        debug?.(
          'Found',
          call.name,
          `(${call.mode})`,
          call.tags.length ? `[${call.tags.join(', ')}]` : '',
        )
        definitions.push({ ...call, task: null as any })
      }
    },
  })
  return {
    ast,
    definitions,
  }
}

export function createFailedFileTask(
  project: TestProject,
  filepath: string,
  error: Error,
  options?: AstCollectOptions,
): File {
  const config = project.serializedConfig
  const pool = options?.pool ?? config.pool
  const baseFile = createFileTaskOriginal(filepath, config.root, config.name, pool, undefined, {
    typecheck: pool === 'typescript',
    __vitest_label__: config.mergeReportsLabel,
  })
  const file: ParsedFile = {
    ...baseFile,
    mode: 'run',
    start: 0,
    end: 0,
    result: {
      state: 'fail',
      errors: serializeError(error),
    },
  }
  file.file = file
  return file
}

function serializeError(error: any): TestError[] {
  if (error?.__vitest_rollup_error__) {
    return [error]
  }
  return [
    toRollupError(error) ?? {
      name: error.name,
      stack: error.stack,
      message: error.message,
    },
  ]
}

function createFileTask(
  project: TestProject,
  testFilepath: string,
  code: string,
  requestMap: any,
  filepath: string,
  fileTags: string[] | undefined,
  options?: AstCollectOptions,
) {
  const { definitions, ast } = astParseFile(testFilepath, code)
  const indexMap = createIndexLocationsMap(code)
  const map = requestMap && new TraceMap(requestMap)
  const getLocation = (definition: LocalCallDefinition) => {
    const processedLocation = indexMap.get(definition.start)
    if (map && processedLocation) {
      const originalLocation = originalPositionFor(map, {
        line: processedLocation.line,
        column: processedLocation.column,
      })
      if (originalLocation.column != null) {
        verbose?.(
          `Found location for`,
          definition.type,
          definition.name,
          `${processedLocation.line}:${processedLocation.column + 1}`,
          '->',
          `${originalLocation.line}:${originalLocation.column + 1}`,
        )
        return {
          line: originalLocation.line,
          column: originalLocation.column + 1,
        }
      }
    }
    debug?.(
      'Cannot find original location for',
      definition.type,
      definition.name,
      `${definition.start}`,
    )
  }
  const file = buildFileTask(project, filepath, definitions, ast, getLocation, fileTags, options)
  return { file, definitions }
}

function buildFileTask(
  project: TestProject,
  filepath: string,
  definitions: LocalCallDefinition[],
  range: { start: number; end: number },
  getLocation: (definition: LocalCallDefinition) => { line: number; column: number } | undefined,
  fileTags: string[] | undefined,
  options?: AstCollectOptions,
): ParsedFile {
  const config = project.serializedConfig
  const pool = options?.pool ?? config.pool
  const baseFile = createFileTaskOriginal(filepath, config.root, config.name, pool, undefined, {
    typecheck: pool === 'typescript',
    __vitest_label__: config.mergeReportsLabel,
  })
  const file: ParsedFile = {
    ...baseFile,
    mode: 'run',
    start: range.start,
    end: range.end,
    tags: fileTags || [],
  }
  file.file = file
  let lastSuite: ParsedSuite = file as any
  const updateLatestSuite = (index: number) => {
    while (lastSuite.suite && lastSuite.end < index) {
      lastSuite = lastSuite.suite as ParsedSuite
    }
    return lastSuite
  }
  definitions
    .sort((a, b) => a.start - b.start)
    .forEach((definition) => {
      const latestSuite = updateLatestSuite(definition.start)
      // type tests are never executed, so their conditions cannot be evaluated
      let mode = definition.conditional && pool === 'typescript' ? 'skip' : definition.mode
      if (latestSuite.mode !== 'run') {
        // inherit suite mode, if it's set
        mode = latestSuite.mode
      }
      const location = getLocation(definition)
      // Inherit tags from parent suite and merge with own tags
      const parentTags = latestSuite.tags || []
      const taskTags = unique([...parentTags, ...definition.tags])
      const concurrent = definition.concurrent ?? latestSuite.concurrent

      if (definition.type === 'suite') {
        const task: ParsedSuite = {
          type: definition.type,
          id: '',
          suite: latestSuite,
          file,
          tasks: [],
          mode,
          each: definition.dynamic,
          concurrent,
          name: definition.name,
          fullName: createTaskName([latestSuite.fullName, definition.name]),
          fullTestName: createTaskName([latestSuite.fullTestName, definition.name]),
          end: definition.end,
          start: definition.start,
          location,
          dynamic: definition.dynamic,
          meta: {},
          tags: taskTags,
        }
        definition.task = task
        latestSuite.tasks.push(task)
        if (mode === 'only') {
          markAncestorsContainOnly(latestSuite)
        }
        lastSuite = task
        return
      }
      validateTags(config, taskTags)
      const task: ParsedTest = {
        type: definition.type,
        id: '',
        suite: latestSuite,
        file,
        each: definition.dynamic,
        concurrent,
        mode,
        context: {} as any, // not used on the server
        name: definition.name,
        fullName: createTaskName([latestSuite.fullName, definition.name]),
        fullTestName: createTaskName([latestSuite.fullTestName, definition.name]),
        end: definition.end,
        start: definition.start,
        location,
        dynamic: definition.dynamic,
        meta: {},
        timeout: 0,
        annotations: [],
        artifacts: [],
        benchmarks: [],
        tags: taskTags,
      }
      definition.task = task
      latestSuite.tasks.push(task)
      if (mode === 'only') {
        markAncestorsContainOnly(latestSuite)
      }
    })
  calculateSuiteHash(file)
  markDynamicTests(file.tasks)
  if (!file.tasks.length) {
    file.result = {
      state: 'fail',
      errors: [
        {
          name: 'Error',
          message: `No test suite found in file ${filepath}`,
        },
      ],
    }
  }
  return file
}

export async function astCollectTests(project: TestProject, filepath: string): Promise<File> {
  const information = await astCollectFileInformation(project, filepath)
  return information.file
}

export async function astCollectFileInformation(
  project: TestProject,
  filepath: string,
  options?: AstCollectOptions,
): Promise<FileInformation> {
  const request = await transformSSR(project, filepath)
  const testFilepath = relative(project.config.root, filepath)
  if (!request) {
    debug?.('Cannot parse', testFilepath, "(vite didn't return anything)")
    return {
      file: createFailedFileTask(
        project,
        filepath,
        new Error(`Failed to parse ${testFilepath}. Vite didn't return anything.`),
        options,
      ),
      filepath,
      parsed: '',
      map: null,
      definitions: [],
    }
  }
  // the transform for the module loader found the calls already
  if (request.__vitestTestCalls && options?.pool !== 'typescript') {
    const definitions: LocalCallDefinition[] = request.__vitestTestCalls.map((call) => ({
      ...call,
      task: null as any,
    }))
    const file = buildFileTask(
      project,
      filepath,
      definitions,
      { start: 0, end: Number.POSITIVE_INFINITY },
      (definition) => definition.location,
      request.fileTags,
      options,
    )
    return { file, filepath, parsed: request.code, map: request.map, definitions }
  }
  const { file, definitions } = createFileTask(
    project,
    testFilepath,
    request.code,
    request.map,
    filepath,
    request.fileTags,
    options,
  )
  return {
    file,
    filepath,
    parsed: request.code,
    map: request.map,
    definitions,
  }
}

async function transformSSR(project: TestProject, filepath: string) {
  // Read original file content to extract pragmas (environment, tags)
  const originalCode = await fs.readFile(filepath, 'utf-8').catch(() => '')
  const { env: pragmaEnv, tags: fileTags } = detectCodeBlock(originalCode)

  // Use environment from pragma if defined, otherwise fall back to config
  const environment = pragmaEnv || project.config.environment
  const env = getTransformEnvironment(
    project.vite,
    environment === 'jsdom' || environment === 'happy-dom'
      ? project.vite.environments.client
      : project.vite.environments.ssr,
  )

  const transformResult = await project._transformService.transform(filepath, env)

  return transformResult ? { ...transformResult, fileTags } : null
}

// Walk up from the suite a task was added to, marking each ancestor as
// containing an `only` task. Stops at the first already-marked ancestor (its
// own ancestors are already marked), keeping the total work linear.
function markAncestorsContainOnly(suite: Suite) {
  let current: Suite | undefined = suite
  while (current && !current.containsOnly) {
    current.containsOnly = true
    current = current.suite
  }
}

function markDynamicTests(tasks: Task[]) {
  for (const task of tasks) {
    if (task.dynamic) {
      task.id += '-dynamic'
    }
    if ('tasks' in task) {
      markDynamicTests(task.tasks)
    }
  }
}

function escapeRegex(str: string) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const kReplacers = new Map<string, string>([
  ['%i', '\\d+?'],
  ['%#', '\\d+?'],
  ['%d', '[\\d.eE+-]+?'],
  ['%f', '[\\d.eE+-]+?'],
  ['%s', '.+?'],
  ['%j', '.+?'],
  ['%o', '.+?'],
  ['%%', '%'],
])

export function escapeTestName(label: string, dynamic: boolean): string {
  if (!dynamic) {
    return escapeRegex(label)
  }

  // Replace object access patterns ($value, $obj.a) with %s first
  let pattern = label.replace(/\$[a-z_.]+/gi, '%s')
  pattern = escapeRegex(pattern)
  // Replace percent placeholders with their respective regex
  pattern = pattern.replace(/%[i#dfsjo%]/g, (m) => kReplacers.get(m) || m)
  return pattern
}
