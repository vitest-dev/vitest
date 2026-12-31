import type { CoverageMap } from '@vitest/istanbul-lib-coverage'
import type { ProxifiedModule } from 'magicast'
import type { Profiler } from 'node:inspector'
import type {
  CoverageProvider,
  CoverageV8Options,
  ReportContext,
  TestProject,
  Vite,
  Vitest,
} from 'vitest/node'
import { existsSync, promises as fs } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
// @ts-expect-error -- untyped
import { mergeScriptCovs } from '@bcoe/v8-coverage'
import * as libCoverage from '@vitest/istanbul-lib-coverage'
import * as libReport from '@vitest/istanbul-lib-report'
import astV8ToIstanbul from 'ast-v8-to-istanbul'
import { parseModule } from 'magicast'
import { createDebug } from 'obug'
import { normalize } from 'pathe'
import { provider } from 'std-env'
import c from 'tinyrainbow'
import { BaseCoverageProvider, parseAstAsync } from 'vitest/node'
import { version } from '../package.json' with { type: 'json' }
import { commands } from './commands'

export interface ScriptCoverageWithOffset extends Profiler.ScriptCoverage {
  startOffset: number

  /** Whether script ran outside Vite, e.g. in sub-processes or worker threads */
  isExtendedContext?: boolean
}

type AstNode = Parameters<NonNullable<CoverageV8Options['ignoreNode']>>[0]

interface RawCoverage {
  result: ScriptCoverageWithOffset[]
}

const FILE_PROTOCOL = 'file://'

const debug = createDebug('vitest:coverage')

export class V8CoverageProvider extends BaseCoverageProvider implements CoverageProvider {
  name = 'v8' as const
  version: string = version

  initialize(ctx: Vitest): void {
    this._initialize(ctx)

    if (this.options.mcdc) {
      ctx.logger.warn(
        c.yellow(
          `"coverage.mcdc" is supported only by the istanbul provider, MC/DC is not collected.`,
        ),
      )
    }

    for (const project of ctx.projects) {
      if (project.isBrowserEnabled() && project.browser) {
        for (const [name, command] of Object.entries(commands)) {
          project.browser.registerCommand(`__vitest_${name}` as any, command)
        }
      }
    }

    if (this.options.autoAttachSubprocess) {
      const isAnyThreadsPools = ctx.projects.some(
        (p) => p.config.pool === 'threads' || p.config.pool === 'vmThreads',
      )

      if (isAnyThreadsPools) {
        // Work-around for https://github.com/nodejs/node/issues/46378
        // Node never does anything with this directory, it's just required so that
        // the next Workers read **their** env.NODE_V8_COVERAGE.
        // Node never creates this .unused directory at all.
        process.env.NODE_V8_COVERAGE = `${this.coverageFilesDirectory}/.unused`
      }
    }
  }

  createCoverageMap(): CoverageMap {
    return libCoverage.createCoverageMap({})
  }

  async generateCoverage({ allTestsRun }: ReportContext): Promise<CoverageMap> {
    const start = debug.enabled ? performance.now() : 0

    const coverageMap = this.createCoverageMap()

    const mergedScripts = new Map<string, ScriptCoverageWithOffset>()
    const autoAttachSubprocess = this.options.autoAttachSubprocess

    await this.readCoverageFiles<RawCoverage>({
      onFileRead(coverage) {
        for (const script of coverage.result) {
          const isExtendedContext = autoAttachSubprocess && script.isExtendedContext

          // Same file can run in both module runner and child process, but with different source code
          const key = isExtendedContext ? `extended-context:${script.url}` : script.url

          const previous = mergedScripts.get(key)
          const merged: typeof script = mergeScriptCovs(previous ? [previous, script] : [script])

          merged.startOffset ||= previous?.startOffset || script.startOffset || 0

          if (isExtendedContext) {
            merged.isExtendedContext = true
          }

          mergedScripts.set(key, merged)
        }
      },
      onFinished: async (project, environment) => {
        // Source maps can change based on projectName and transform mode.
        // Coverage transform re-uses source maps so we need to separate transforms from each other.
        const converted = await this.convertCoverage(
          { result: Array.from(mergedScripts.values()) },
          project,
          environment,
        )

        coverageMap.merge(converted)

        mergedScripts.clear()
      },
      onDebug: debug,
    })

    // Include untested files when all tests were run (not a single file re-run)
    // or if previous results are preserved by "cleanOnRerun: false"
    if (this.options.include != null && (allTestsRun || !this.options.cleanOnRerun)) {
      const coveredFiles = coverageMap.files()
      const untestedCoverage = await this.getCoverageMapForUncoveredFiles(coveredFiles)

      coverageMap.merge(untestedCoverage)
    }

    coverageMap.filter((filename) => {
      const exists = existsSync(filename)

      if (this.options.excludeAfterRemap) {
        return exists && this.isIncluded(filename)
      }

      return exists
    })

    if (debug.enabled) {
      debug(`Generate coverage total time ${(performance.now() - start!).toFixed()} ms`)
    }

    return coverageMap
  }

  async generateReports(coverageMap: CoverageMap, allTestsRun?: boolean): Promise<void> {
    if (provider === 'stackblitz') {
      this.ctx.logger.log(
        c.blue(' % ') +
          c.yellow('@vitest/coverage-v8 does not work on Stackblitz. Report will be empty.'),
      )
    }

    const context = libReport.createContext({
      dir: this.options.reportsDirectory,
      coverageMap,
      watermarks: this.options.watermarks,
    })

    if (this.hasTerminalReporter(this.options.reporter)) {
      this.ctx.logger.log(c.blue(' % ') + c.dim('Coverage report from ') + c.yellow(this.name))
    }

    for (const reporter of this.options.reporter) {
      // Type assertion required for custom reporters
      const reportInstance = await libReport.createAsync(
        reporter[0] as Parameters<typeof libReport.create>[0],
        {
          skipFull: this.options.skipFull,
          projectRoot: this.ctx.config.root,
          ...reporter[1],
        },
      )

      reportInstance.execute(context)
    }

    if (this.options.thresholds) {
      await this.reportThresholds(coverageMap, allTestsRun)
    }
  }

  async parseConfigModule(configFilePath: string): Promise<ProxifiedModule<any>> {
    const contents = await fs.readFile(configFilePath, 'utf8')

    return parseModule(`${contents}${this.autoUpdateMarker}`)
  }

  private async getCoverageMapForUncoveredFiles(testedFiles: string[]): Promise<CoverageMap> {
    const transform = this.createUncoveredFileTransformer(this.ctx)

    const uncoveredFiles = await this.getUntestedFiles(testedFiles)

    let index = 0

    const coverageMap = this.createCoverageMap()

    for (const chunk of this.toSlices(uncoveredFiles, this.options.processingConcurrency)) {
      if (debug.enabled) {
        index += chunk.length
        debug('Uncovered files %d/%d', index, uncoveredFiles.length)
      }

      await Promise.all(
        chunk.map(async (filename) => {
          let timeout: ReturnType<typeof setTimeout> | undefined
          let start: number | undefined

          if (debug.enabled) {
            start = performance.now()
            timeout = setTimeout(
              () => debug(c.bgRed(`File "${filename}" is taking longer than 3s`)),
              3_000,
            )
          }

          // Do not use pathToFileURL to avoid encoding filename parts
          const url = `file://${filename[0] === '/' ? '' : '/'}${filename}`

          const sources = await this.getSources(url, transform)

          coverageMap.merge(await this.remapCoverage(url, 0, sources, []))

          if (debug.enabled) {
            clearTimeout(timeout)

            const diff = performance.now() - start!
            const color = diff > 500 ? c.bgRed : c.bgGreen
            debug(`${color(` ${diff.toFixed()} ms `)} ${filename}`)
          }
        }),
      )
    }

    return coverageMap
  }

  private async remapCoverage(
    filename: string,
    wrapperLength: number,
    result: Awaited<ReturnType<typeof this.getSources>>,
    functions: Profiler.FunctionCoverage[],
  ) {
    let ast

    try {
      ast = await parseAstAsync(result.code)
    } catch (error) {
      this.ctx.logger.error(`Failed to parse ${filename}. Excluding it from coverage.\n`, error)
      return {}
    }

    return (await astV8ToIstanbul<AstNode>({
      code: result.code,
      sourceMap: result.map,
      ast,
      coverage: { functions, url: filename },
      ignoreClassMethods: this.options.ignoreClassMethods,
      wrapperLength,
      ignoreNode: (node, type) => {
        // SSR transformed imports
        if (
          type === 'statement' &&
          node.type === 'VariableDeclarator' &&
          node.id.type === 'Identifier' &&
          isImportVariable(node.id.name)
        ) {
          return true
        }

        // SSR transformed CJS interop import binding, e.g.
        // const randomUUID = __vite_ssr_import_0__.default["randomUUID"];
        if (
          type === 'statement' &&
          node.type === 'VariableDeclarator' &&
          node.init &&
          node.init.type === 'MemberExpression' &&
          node.init.computed &&
          node.init.property.type === 'Literal' &&
          node.init.object.type === 'MemberExpression' &&
          !node.init.object.computed &&
          node.init.object.property.type === 'Identifier' &&
          node.init.object.property.name === 'default' &&
          node.init.object.object.type === 'Identifier' &&
          isImportVariable(node.init.object.object.name)
        ) {
          return true
        }

        // `export *` of the module loader of `experimental.syncModuleRunner`
        if (type === 'statement' && node.type === 'ExpressionStatement') {
          const expression =
            node.expression.type === 'AwaitExpression' ? node.expression.argument : node.expression
          if (
            expression.type === 'CallExpression' &&
            expression.callee.type === 'Identifier' &&
            expression.callee.name === '__module_runner_export_all__'
          ) {
            return true
          }
        }

        // SSR transformed exports vite@>6.3.5
        if (
          type === 'statement' &&
          node.type === 'ExpressionStatement' &&
          node.expression.type === 'AssignmentExpression' &&
          node.expression.left.type === 'MemberExpression' &&
          node.expression.left.object.type === 'Identifier' &&
          node.expression.left.object.name === '__vite_ssr_exports__'
        ) {
          return true
        }

        // SSR transformed exports vite@^6.3.5
        if (
          type === 'statement' &&
          node.type === 'VariableDeclarator' &&
          node.id.type === 'Identifier' &&
          (node.id.name === '__vite_ssr_export_default__' ||
            node.id.name === '__module_runner_export_default__')
        ) {
          return true
        }

        // CJS imports as ternaries - e.g.
        // const React = __vite__cjsImport0_react.__esModule ? __vite__cjsImport0_react.default : __vite__cjsImport0_react;
        // const React = !__vite__cjsImport0_react.__esModule ? __vite__cjsImport0_react : __vite__cjsImport0_react.default;
        if (type === 'branch' && node.type === 'ConditionalExpression') {
          const test =
            node.test.type === 'UnaryExpression' && node.test.operator === '!'
              ? node.test.argument
              : node.test

          if (
            test.type === 'MemberExpression' &&
            test.object.type === 'Identifier' &&
            test.object.name.startsWith('__vite__cjsImport') &&
            test.property.type === 'Identifier' &&
            test.property.name === '__esModule'
          ) {
            return true
          }
        }

        // CJS namespace imports wrapped in interop helper - e.g.
        // const React = ((m, n) => n || !m?.__esModule ? { ...m, default: m } : m)(__vite__cjsImport0_react, 1);
        if (
          type === 'statement' &&
          node.type === 'VariableDeclarator' &&
          node.init?.type === 'CallExpression' &&
          node.init.callee.type === 'ArrowFunctionExpression' &&
          node.init.arguments[0]?.type === 'Identifier' &&
          node.init.arguments[0].name.startsWith('__vite__cjsImport')
        ) {
          return 'ignore-this-and-nested-nodes'
        }

        // in-source test with "if (import.meta.vitest)"
        if (
          (type === 'branch' || type === 'statement') &&
          node.type === 'IfStatement' &&
          node.test.type === 'MemberExpression' &&
          node.test.property.type === 'Identifier' &&
          node.test.property.name === 'vitest'
        ) {
          // SSR
          if (node.test.object.type === 'Identifier' && isImportMeta(node.test.object.name)) {
            return 'ignore-this-and-nested-nodes'
          }

          // Web
          if (
            node.test.object.type === 'MetaProperty' &&
            node.test.object.meta.name === 'import' &&
            node.test.object.property.name === 'meta'
          ) {
            return 'ignore-this-and-nested-nodes'
          }
        }

        // Browser mode's "import.meta.env ="
        if (
          type === 'statement' &&
          node.type === 'ExpressionStatement' &&
          node.expression.type === 'AssignmentExpression' &&
          node.expression.left.type === 'MemberExpression' &&
          node.expression.left.object.type === 'MetaProperty' &&
          node.expression.left.object.meta.name === 'import' &&
          node.expression.left.object.property.name === 'meta' &&
          node.expression.left.property.type === 'Identifier' &&
          node.expression.left.property.name === 'env'
        ) {
          return true
        }

        // SSR mode's "import.meta.env ="
        if (
          type === 'statement' &&
          node.type === 'ExpressionStatement' &&
          node.expression.type === 'AssignmentExpression' &&
          node.expression.left.type === 'MemberExpression' &&
          node.expression.left.object.type === 'Identifier' &&
          isImportMeta(node.expression.left.object.name)
        ) {
          return true
        }

        // SWC's decorators
        if (
          type === 'statement' &&
          node.type === 'ExpressionStatement' &&
          node.expression.type === 'CallExpression' &&
          node.expression.callee.type === 'Identifier' &&
          node.expression.callee.name === '_ts_decorate'
        ) {
          return 'ignore-this-and-nested-nodes'
        }

        return this.options.ignoreNode?.(node, type)
      },
    })) as libCoverage.CoverageMapData
  }

  private async getSources(
    url: string,
    onTransform: (
      filepath: string,
      isExtendedContext?: ScriptCoverageWithOffset['isExtendedContext'],
    ) => Promise<Vite.TransformResult | undefined | null>,
    functions: Profiler.FunctionCoverage[] = [],
    isExtendedContext: ScriptCoverageWithOffset['isExtendedContext'] = false,
  ): Promise<{
    code: string
    map?: Vite.Rollup.SourceMap
  }> {
    // TODO: need to standardize file urls before this call somehow, this is messy
    const filepath = /^file:\/\/\/\w:\//.test(url)
      ? url.slice(8)
      : removeStartsWith(url, FILE_PROTOCOL)
    // TODO: do we still need to "catch" here? why would it fail?
    const transformResult = await onTransform(filepath, isExtendedContext).catch(() => null)

    const map = transformResult?.map as Vite.Rollup.SourceMap | undefined
    const code = transformResult?.code

    if (code == null) {
      const filePath = normalize(fileURLToPath(url))

      const original = await fs.readFile(filePath, 'utf-8').catch(() => {
        // If file does not exist construct a dummy source for it.
        // These can be files that were generated dynamically during the test run and were removed after it.
        const length = findLongestFunctionLength(functions)
        return '/'.repeat(length)
      })

      return { code: original }
    }

    // Vue needs special handling for "map.sources"
    if (map) {
      map.sources ||= []

      map.sources = map.sources
        .filter((source) => source != null)
        .map((source) => new URL(source, url).href)

      if (map.sources.length === 0) {
        map.sources.push(url)
      }
    }

    return { code, map }
  }

  private async convertCoverage(
    coverage: RawCoverage,
    project: TestProject = this.ctx.getRootProject(),
    environment: string,
  ): Promise<CoverageMap> {
    const onTransform = async (
      filepath: string,
      isExtendedContext: ScriptCoverageWithOffset['isExtendedContext'] = false,
    ) => {
      const result = await this.transformFile(filepath, project, environment, !isExtendedContext)
      if (result && project.isBrowserEnabled()) {
        return { ...result, code: `${result.code}// <inline-source-map>` }
      }
      return result
    }

    const scriptCoverages = []

    const isBundled = !!project.vite.environments[environment]?.bundledDev
    const bundledScripts: ScriptCoverageWithOffset[] = []

    for (const result of coverage.result) {
      if (isBundled && !result.isExtendedContext) {
        bundledScripts.push(result)
        continue
      }

      if (environment === 'client' && project.isBrowserEnabled()) {
        if (result.url.startsWith('/@fs')) {
          result.url = `${FILE_PROTOCOL}${removeStartsWith(result.url, '/@fs')}`
        } else if (result.url.startsWith(project.config.root)) {
          result.url = `${FILE_PROTOCOL}${result.url}`
        } else {
          result.url = `${FILE_PROTOCOL}${project.config.root}${result.url}`
        }
      }

      let filePath

      // Skip results that cannot be converted to file paths, for example virtual files that don't prefix to project root
      try {
        filePath = fileURLToPath(result.url)
      } catch {
        continue
      }

      if (this.isIncluded(filePath)) {
        scriptCoverages.push({ ...result, url: decodeURIComponent(result.url) })
      }
    }

    const coverageMap = this.createCoverageMap()
    let index = 0

    for (const chunk of this.toSlices(bundledScripts, this.options.processingConcurrency)) {
      await Promise.all(
        chunk.map(async (script) => {
          coverageMap.merge(await this.convertBundledScript(script, project, environment))
        }),
      )
    }

    for (const chunk of this.toSlices(scriptCoverages, this.options.processingConcurrency)) {
      if (debug.enabled) {
        index += chunk.length
        debug('Converting %d/%d', index, scriptCoverages.length)
      }

      await Promise.all(
        chunk.map(async ({ url, functions, startOffset, isExtendedContext }) => {
          let timeout: ReturnType<typeof setTimeout> | undefined
          let start: number | undefined

          if (debug.enabled) {
            start = performance.now()
            timeout = setTimeout(
              () => debug(c.bgRed(`File "${fileURLToPath(url)}" is taking longer than 3s`)),
              3_000,
            )
          }

          const sources = await this.getSources(url, onTransform, functions, isExtendedContext)

          coverageMap.merge(await this.remapCoverage(url, startOffset, sources, functions))

          if (debug.enabled) {
            clearTimeout(timeout)

            const diff = performance.now() - start!
            const color = diff > 500 ? c.bgRed : c.bgGreen
            debug(`${color(` ${diff.toFixed()} ms `)} ${fileURLToPath(url)}`)
          }
        }),
      )
    }

    return coverageMap
  }

  // a chunk contains several source files, so the filters apply to the sources instead of the script
  private async convertBundledScript(
    { url, functions, startOffset }: ScriptCoverageWithOffset,
    project: TestProject,
    environment: string,
  ): Promise<libCoverage.CoverageMapData> {
    const isBrowser = project.isBrowserEnabled()
    const script = this.getBundledScript(
      isBrowser ? url : normalize(fileURLToPath(url)),
      project,
      environment,
    )
    const isIncluded = (source: string | null) => source != null && this.isIncluded(source)

    if (!script || !script.map.sources.some(isIncluded)) {
      return {}
    }

    const code = isBrowser ? `${script.code}// <inline-source-map>` : script.code
    const map = {
      ...script.map,
      sources: script.map.sources.map((source) => source && pathToFileURL(source).href),
    } as Vite.Rollup.SourceMap
    const scriptUrl = isBrowser ? pathToFileURL(url).href : url
    const data = await this.remapCoverage(scriptUrl, startOffset, { code, map }, functions)

    return Object.fromEntries(Object.entries(data).filter(([file]) => isIncluded(file)))
  }
}

/**
 * Find the function with highest `endOffset` to determine the length of the file
 */
function findLongestFunctionLength(functions: Profiler.FunctionCoverage[]) {
  return functions.reduce((previous, current) => {
    const maxEndOffset = current.ranges.reduce(
      (endOffset, range) => Math.max(endOffset, range.endOffset),
      0,
    )

    return Math.max(previous, maxEndOffset)
  }, 0)
}

function removeStartsWith(filepath: string, start: string) {
  if (filepath.startsWith(start)) {
    return filepath.slice(start.length)
  }

  return filepath
}

// the import variables of Vite's transform and of the module loader of `experimental.syncModuleRunner`
function isImportVariable(name: string): boolean {
  return name.startsWith('__vite_ssr_import_') || name.startsWith('__module_runner_import_')
}

function isImportMeta(name: string): boolean {
  return name === '__vite_ssr_import_meta__' || name === '__module_runner_import_meta__'
}
