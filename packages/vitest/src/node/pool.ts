import type { Awaitable } from '@vitest/utils'
import type { ContextTestEnvironment } from '../types/worker'
import type { Vitest } from './core'
import type { BrowserPool } from './pools/browser'
import type { PoolRunnerInitializer, PoolTask } from './pools/types'
import type { TestProject } from './project'
import type { TestSpecification } from './test-specification'
import type { ResolvedConfig } from './types/config'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire, findPackageJSON } from 'node:module'
import * as nodeos from 'node:os'
import process from 'node:process'
import { isatty } from 'node:tty'
import { pathToFileURL } from 'node:url'
import { join, resolve } from 'pathe'
import c from 'tinyrainbow'
import { version as viteVersion } from 'vite'
import { rootDir } from '../paths'
import { isWindows } from '../utils/env'
import { getWorkerMemoryLimit, stringToBytes } from '../utils/memory-limit'
import { getSpecificationsOptions } from '../utils/test-helpers'
import { createBrowserPool } from './pools/browser'
import { supportsReadOnlyCompileCache } from './pools/compileCache'
import { Pool } from './pools/pool'

const suppressWarningsPath = resolve(rootDir, './suppress-warnings.cjs')

const COMPILE_CACHE_MIN_FILES_RATIO = 10

type RunWithFiles = (files: TestSpecification[], invalidates?: string[]) => Promise<void>

export interface ProcessPool {
  name: string
  runTests: RunWithFiles
  collectTests: RunWithFiles
  close?: () => Awaitable<void>
}

interface PoolProcessOptions {
  execArgv: string[]
  env: Record<string, string>
}

export function getFilePoolName(project: TestProject): ResolvedConfig['pool'] {
  if (project.config.browser.enabled) {
    return 'browser'
  }
  return project.config.pool
}

export function createPool(ctx: Vitest): ProcessPool {
  const pool = new Pool(
    {
      distPath: ctx.distPath,
      teardownTimeout: ctx.config.teardownTimeout,
      state: ctx.state,
    },
    ctx.logger,
  )

  const options = resolveOptions(ctx)

  let browserPool: BrowserPool | undefined
  let nodeInstancesPromise: Promise<PoolRunnerInitializer> | undefined

  async function executeTests(
    method: 'run' | 'collect',
    specs: TestSpecification[],
    invalidates?: string[],
  ): Promise<void> {
    ctx.onCancel(() => pool.cancel())

    const taskGroups: {
      tasks: PoolTask[]
      maxWorkers: number
      // browser pool has a more complex logic, so we keep it separately for now
      browserSpecs: TestSpecification[]
    }[] = []
    let workerId = 1

    const { environments, tags } = await getSpecificationsOptions(specs)
    const groups = groupSpecs(specs, environments)

    const projectEnvs = new WeakMap<TestProject, Partial<NodeJS.ProcessEnv>>()
    const projectExecArgvs = new WeakMap<TestProject, string[]>()
    const compileCacheFiles = countCompileCacheFiles(specs)

    for (const group of groups) {
      if (!group) {
        continue
      }

      const taskGroup: PoolTask[] = []
      const browserSpecs: TestSpecification[] = []
      taskGroups.push({
        tasks: taskGroup,
        maxWorkers: group.maxWorkers,
        browserSpecs,
      })

      for (const specs of group.specs) {
        const { project, pool } = specs[0]
        if (pool === 'browser') {
          browserSpecs.push(...specs)
          continue
        }

        const environment = environments.get(specs[0])!
        if (!environment) {
          throw new Error(`Cannot find the environment. This is a bug in Vitest.`)
        }

        let env = projectEnvs.get(project)
        if (!env) {
          env = {
            ...process.env,
            ...options.env,
            ...ctx.config.env,
            ...project.config.env,
          }

          // V8 serializes compile-cached scripts without the source positions
          // that precise coverage relies on, so the compile cache must stay off
          // for the v8 provider (and custom providers, whose mechanism we can't
          // assume) in workers and any process they spawn. istanbul instruments
          // the source at transform time, so the cache is harmless there and the
          // boot speedup is kept.
          if (ctx.config.coverage.enabled && ctx.config.coverage.provider !== 'istanbul') {
            delete env.NODE_COMPILE_CACHE
            env.NODE_DISABLE_COMPILE_CACHE = '1'
          }

          // Node reads the variable when the worker starts, so the cache also covers
          // Vitest itself, and the worker removes it. The first workers only write
          // the cache, so it pays off only with many more test files than parallel
          // workers. On macOS and Windows, the file operations for one cache file
          // per module cost more than the cache saves.
          const compileCacheDir = join(project.tmpDir, 'compile-cache')
          if (
            process.platform === 'linux' &&
            !process.versions.bun &&
            !process.versions.deno &&
            isCompileCachePool(getFilePoolName(project)) &&
            project.config.isolate &&
            !env.NODE_COMPILE_CACHE &&
            !env.NODE_COMPILE_CACHE_READONLY &&
            !env.NODE_COMPILE_CACHE_PORTABLE &&
            env.NODE_DISABLE_COMPILE_CACHE === undefined &&
            ((compileCacheFiles.get(project) ?? 0) >=
              COMPILE_CACHE_MIN_FILES_RATIO * project.config.maxWorkers ||
              existsSync(compileCacheDir))
          ) {
            env.NODE_COMPILE_CACHE = compileCacheDir
            env.VITEST_INTERNAL_COMPILE_CACHE = '1'
          }

          // env are case-insensitive on Windows, but spawned processes don't support it
          if (isWindows) {
            for (const name in env) {
              env[name.toUpperCase()] = env[name]
            }
          }
          projectEnvs.set(project, env)
        }

        let execArgv = projectExecArgvs.get(project)
        if (!execArgv) {
          const conditions = resolveConditions(project)
          execArgv = [...options.execArgv, ...conditions, ...project.config.execArgv]
          projectExecArgvs.set(project, execArgv)
        }

        taskGroup.push({
          context: {
            files: specs.map((spec) => ({
              filepath: spec.moduleId,
              fileTags: tags.get(spec),
              testLocations: spec.testLines,
              testNamePattern: spec.testNamePattern,
              testIds: spec.testIds,
              testNames: spec.testNames,
              testTagsFilter: spec.testTagsFilter,
            })),
            // Vitest's own pools don't read it, but a custom pool whose worker outlives a run can use it
            invalidates,
            providedContext: project.getProvidedContext(),
            workerId: workerId++,
            environment,
          },
          project,
          env,
          execArgv,
          worker: pool,
          isolate: project.config.isolate,
          memoryLimit: getMemoryLimit(ctx.config, pool) ?? null,
        })
      }
    }

    const nodeInstancesRoots = new Set<string>()
    for (const { tasks } of taskGroups) {
      for (const task of tasks) {
        if (task.worker === 'node-instances' && !task.project.config.poolRunner) {
          nodeInstancesRoots.add(task.project.config.root)
        }
      }
    }
    if (nodeInstancesRoots.size > 0) {
      for (const project of ctx.projects) {
        if (
          !project.config.browser.enabled &&
          !(project.config.typecheck.enabled && project.config.typecheck.only) &&
          project.config.pool === 'node-instances' &&
          !project.config.poolRunner
        ) {
          nodeInstancesRoots.add(project.config.root)
        }
      }
      nodeInstancesPromise ??= loadNodeInstancesPool(ctx, [
        ctx.config.root,
        ...nodeInstancesRoots,
      ]).catch((error) => {
        nodeInstancesPromise = undefined
        throw error
      })
      pool.registerPoolRunner(await nodeInstancesPromise)
    }

    const results: PromiseSettledResult<void>[] = []

    for (const { tasks, browserSpecs, maxWorkers } of taskGroups) {
      pool.setMaxWorkers(maxWorkers)

      const promises = tasks.map(async (task) => {
        if (ctx.isCancelling) {
          return ctx.state.cancelFiles(task.context.files, task.project)
        }

        try {
          await pool.run(task, method)
        } catch (error) {
          // Intentionally cancelled
          if (!ctx.isCancelling || !(error instanceof Error) || error.message !== 'Cancelled') {
            throw error
          }
        }

        // a worker with several files stops before the remaining ones when the run is cancelled
        if (ctx.isCancelling) {
          ctx.state.cancelFiles(task.context.files, task.project)
        }
      })

      if (browserSpecs.length) {
        browserPool ??= createBrowserPool(ctx)
        promises.push(browserPool.runTests(method, browserSpecs, { maxWorkers }))
      }

      const groupResults = await Promise.allSettled(promises)

      results.push(...groupResults)
    }

    const errors = results
      .filter((result) => result.status === 'rejected')
      .map((result) => result.reason)

    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        'Errors occurred while running tests. For more information, see serialized error.',
      )
    }
  }

  return {
    name: 'default',
    runTests: (files, invalidates) => executeTests('run', files, invalidates),
    collectTests: (files, invalidates) => executeTests('collect', files, invalidates),
    async close() {
      await Promise.all([
        pool.close(),
        browserPool?.close(),
        ...ctx.projects.map((project) => project.typechecker?.stop()),
      ])
    },
  }
}

async function loadNodeInstancesPool(ctx: Vitest, roots: string[]): Promise<PoolRunnerInitializer> {
  const pkgName = '@vitest/pool-node-instances'
  let mod: unknown
  let packageJsonPath: string | undefined
  try {
    let specifier = pkgName
    for (const root of new Set(roots)) {
      try {
        const base = join(root, 'package.json')
        const req = createRequire(base)
        specifier = pathToFileURL(req.resolve(pkgName)).href
        packageJsonPath = findPackageJSON?.(pkgName, pathToFileURL(base))
        break
      } catch {}
    }
    packageJsonPath ??= findPackageJSON?.(specifier, import.meta.url)
    mod = await import(/* @vite-ignore */ specifier)
  } catch (error) {
    throw new Error(
      `Failed to load "${pkgName}". Make sure it is installed to use the "node-instances" pool.`,
      { cause: error },
    )
  }
  if (packageJsonPath) {
    try {
      const pkg: unknown = JSON.parse(readFileSync(packageJsonPath, 'utf8'))
      if (
        typeof pkg === 'object' &&
        pkg !== null &&
        'version' in pkg &&
        typeof pkg.version === 'string' &&
        pkg.version !== ctx.version
      ) {
        ctx.logger.warn(
          c.yellow(
            `Loaded ${c.inverse(c.yellow(` vitest@${ctx.version} `))} and ${c.inverse(c.yellow(` ${pkgName}@${pkg.version} `))}.` +
              '\nRunning mixed versions is not supported and may lead into bugs' +
              '\nUpdate your dependencies and make sure the versions match.',
          ),
        )
      }
    } catch {}
  }
  if (
    typeof mod !== 'object' ||
    mod === null ||
    !('nodeInstances' in mod) ||
    typeof mod.nodeInstances !== 'function'
  ) {
    throw new TypeError(`Failed to load "${pkgName}". Export "nodeInstances" is missing.`)
  }
  return mod.nodeInstances()
}

function resolveOptions(ctx: Vitest) {
  // Instead of passing whole process.execArgv to the workers, pick allowed options.
  // Some options may crash worker, e.g. --prof, --title. nodejs/node#41103
  const execArgv = process.execArgv.filter(
    (execArg) =>
      execArg.startsWith('--cpu-prof') ||
      execArg.startsWith('--heap-prof') ||
      execArg.startsWith('--diagnostic-dir'),
  )

  const options: PoolProcessOptions = {
    execArgv: [
      ...execArgv,
      '--experimental-import-meta-resolve',
      // https://github.com/vitest-dev/vitest/issues/8896
      ...((globalThis as any).Deno || process.versions.pnp
        ? []
        : ['--require', suppressWarningsPath]),
    ],
    env: {
      TEST: 'true',
      VITEST: 'true',
      NODE_ENV: process.env.NODE_ENV || 'test',
      VITEST_MODE: ctx.config.watch ? 'WATCH' : 'RUN',
      FORCE_TTY: isatty(1) ? 'true' : '',
    },
  }

  return options
}

function resolveConditions(project: TestProject) {
  // in addition to resolve.conditions Vite also adds production/development,
  // see: https://github.com/vitejs/vite/blob/af2aa09575229462635b7cbb6d248ca853057ba2/packages/vite/src/node/plugins/resolve.ts#L1056-L1080
  const viteMajor = Number(viteVersion.split('.')[0])
  const viteConfig = project.vite.config

  const potentialConditions = new Set(
    viteMajor >= 6
      ? (viteConfig.ssr.resolve?.conditions ?? [])
      : ['production', 'development', ...(viteConfig.resolve.conditions ?? [])],
  )

  return [...potentialConditions]
    .filter((condition) => {
      if (condition === 'production') {
        return viteConfig.isProduction
      }
      if (condition === 'development') {
        return !viteConfig.isProduction
      }
      return true
    })
    .map((condition) => {
      if (viteMajor >= 6 && condition === 'development|production') {
        return viteConfig.isProduction ? 'production' : 'development'
      }
      return condition
    })
    .flatMap((c) => ['--conditions', c])
}

function getMemoryLimit(config: ResolvedConfig, pool: string) {
  if (pool !== 'vmForks' && pool !== 'vmThreads') {
    return null
  }

  const memory = process.constrainedMemory?.() || nodeos.totalmem()
  const limit = getWorkerMemoryLimit(config)

  if (typeof memory === 'number') {
    return stringToBytes(limit, config.watch ? memory / 2 : memory)
  }

  // If totalmem is not supported we cannot resolve percentage based values like 0.5, "50%"
  if (
    (typeof limit === 'number' && limit > 1) ||
    (typeof limit === 'string' && limit.at(-1) !== '%')
  ) {
    return stringToBytes(limit)
  }

  // just ignore "memoryLimit" value because we cannot detect memory limit
  return null
}

function isCompileCachePool(pool: string) {
  return pool === 'forks' || (supportsReadOnlyCompileCache && pool === 'threads')
}

function countCompileCacheFiles(specs: TestSpecification[]) {
  const counts = new Map<TestProject, number>()
  for (const spec of specs) {
    if (isCompileCachePool(spec.pool)) {
      counts.set(spec.project, (counts.get(spec.project) ?? 0) + 1)
    }
  }
  return counts
}

function groupSpecs(
  specs: TestSpecification[],
  environments: WeakMap<TestSpecification, ContextTestEnvironment>,
) {
  // Test files are passed to test runner one at a time, except for Typechecker or when "--maxWorker=1 --no-isolate"
  type SpecsForRunner = TestSpecification[]

  // Tests in a single group are executed with `maxWorkers` parallelism.
  // Next group starts running after previous finishes - allows real sequential tests.
  interface Groups {
    specs: SpecsForRunner[]
    maxWorkers: number
    typecheck?: boolean
  }
  const groups: Groups[] = []

  // Files without file parallelism but without explicit sequence.groupOrder
  const sequential: Groups = { specs: [], maxWorkers: 1 }

  // Type tests are run in a single group, per project
  const typechecks: Record<string, TestSpecification[]> = {}

  const serializedEnvironmentOptions = new Map<ContextTestEnvironment, string>()

  function getSerializedOptions(env: ContextTestEnvironment) {
    const options = serializedEnvironmentOptions.get(env)

    if (options) {
      return options
    }

    const serialized = JSON.stringify(env.options)
    serializedEnvironmentOptions.set(env, serialized)
    return serialized
  }

  function isEqualEnvironments(a: TestSpecification, b: TestSpecification) {
    const aEnv = environments.get(a)
    const bEnv = environments.get(b)

    if (!aEnv && !bEnv) {
      return true
    }

    if (!aEnv || !bEnv || aEnv.name !== bEnv.name) {
      return false
    }

    if (!aEnv.options && !bEnv.options) {
      return true
    }

    if (!aEnv.options || !bEnv.options) {
      return false
    }

    return getSerializedOptions(aEnv) === getSerializedOptions(bEnv)
  }

  // A non-isolated worker is reused only if the next file has the same project and environment
  function groupByEnvironment(specs: SpecsForRunner[]) {
    const environmentGroups: SpecsForRunner[][] = []

    for (const runnerSpecs of specs) {
      const { project, pool } = runnerSpecs[0]
      const canShareWorker =
        !project.config.isolate && pool !== 'browser' && pool !== 'vmThreads' && pool !== 'vmForks'
      const environmentGroup =
        canShareWorker &&
        environmentGroups.find(
          ([[spec]]) => spec.project === project && isEqualEnvironments(spec, runnerSpecs[0]),
        )

      if (environmentGroup) {
        environmentGroup.push(runnerSpecs)
      } else {
        environmentGroups.push([runnerSpecs])
      }
    }

    return environmentGroups.flat()
  }

  specs.forEach((spec) => {
    if (spec.pool === 'typescript') {
      typechecks[spec.project.name] ||= []
      typechecks[spec.project.name].push(spec)
      return
    }

    const order = spec.project.config.sequence.groupOrder
    const isolate = spec.project.config.isolate

    // Files that have disabled parallelism and default groupOrder are set into their own group
    if (isolate === true && order === 0 && spec.project.config.maxWorkers === 1) {
      return sequential.specs.push([spec])
    }

    const maxWorkers = spec.project.config.maxWorkers
    groups[order] ||= { specs: [], maxWorkers }

    // Multiple projects with different maxWorkers but same groupOrder
    if (groups[order].maxWorkers !== maxWorkers) {
      const last = groups[order].specs.at(-1)?.at(-1)?.project.name

      throw new Error(
        `Projects "${last}" and "${spec.project.name}" have different 'maxWorkers' but same 'sequence.groupOrder'.\nProvide unique 'sequence.groupOrder' for them.`,
      )
    }

    // Non-isolated single worker can receive all files at once.
    // vm pools are excluded: their `isolate: false` comes from config
    // resolution rather than the user, because their isolation is a fresh VM
    // context per run request — batching files into a single run request
    // would share one context across all of them.
    if (
      isolate === false &&
      maxWorkers === 1 &&
      spec.pool !== 'vmThreads' &&
      spec.pool !== 'vmForks'
    ) {
      const previous = groups[order].specs[0]?.[0]

      if (
        previous &&
        previous.project.name === spec.project.name &&
        isEqualEnvironments(spec, previous)
      ) {
        return groups[order].specs[0].push(spec)
      }
    }

    groups[order].specs.push([spec])
  })

  groups.forEach((group) => {
    group.specs = groupByEnvironment(group.specs)
  })

  let order = Math.max(0, ...groups.keys()) + 1

  for (const projectName in typechecks) {
    const maxWorkers = typechecks[projectName][0].project.config.maxWorkers
    const previous = groups[order - 1]
    if (previous && previous.typecheck && maxWorkers !== previous.maxWorkers) {
      order += 1
    }

    groups[order] ||= { specs: [], maxWorkers, typecheck: true }
    groups[order].specs.push(typechecks[projectName])
  }

  if (sequential.specs.length) {
    groups.push(sequential)
  }

  return groups
}
