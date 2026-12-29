import type { DevEnvironment } from 'vite'
import type { Vitest } from '../core'
import type { TestProject } from '../project'
import type { ExternalizeReason } from '../resolver'
import type { Finding, FindingsContext } from './findings'
import { existsSync } from 'node:fs'
import { resolve } from 'pathe'
import { getProjectViteEnvironment, getSpecificationViteEnvironment } from '../affected-modules'
import { collectFindings, collectSetupFindings } from './findings'
import { ModuleGraph } from './graph'
import { getMockKey, getPackage } from './utils'

export interface ExplainOptions {
  why?: string
  code?: boolean
}

export interface ExplainReport {
  files: FileReport[]
  /** Findings with the same cause in several files. */
  shared: SharedFinding[]
  /** Findings in the setup files, they affect every test file of the project. */
  setup: SetupReport[]
}

interface SetupReport {
  project: string
  findings: Finding[]
}

interface SharedFinding {
  code: Finding['code']
  message: string
  files: string[]
}

export interface FileReport {
  file: string
  type: 'test' | 'source' | 'dependency'
  error?: string
  /** The projects are limited to the ones with recorded tests that load the file. */
  recorded: boolean
  projects: ProjectReport[]
}

export interface ProjectReport {
  project: string
  viteEnvironment: string
  browser: boolean
  error?: string
  external: boolean
  reason?: ExternalizeReason
  /** How many test files loaded the module, only known if dependencies are recorded. */
  testFiles?: number
  /** Modules loaded by the file, not including the file. */
  modules: { total: number; inlined: number; external: number }
  /** Modules loaded by the setup files, including the setup files. */
  setupModules: number
  findings: Finding[]
  imports: ImportReport[]
  why?: WhyReport
  code?: string
}

export interface ImportReport {
  id: string
  specifier?: string
  line?: number
  dynamic: boolean
  names: string[] | null
  external: boolean
  mocked: boolean
  loadedBySetup: boolean
  /** Modules loaded by the import, including the imported module. */
  loads: number
  /** Modules that are not loaded if the import is removed. */
  onlyHere: number
}

export interface WhyReport {
  target: string
  status: 'loaded' | 'mocked' | 'not-loaded'
  setupFile: boolean
  chain: { id: string; line?: number }[]
}

interface ExplainTarget {
  project: TestProject
  environment: DevEnvironment
  testFiles?: number
}

export async function createExplainReport(
  vitest: Vitest,
  files: string[],
  options: ExplainOptions = {},
): Promise<ExplainReport> {
  await vitest.globTestSpecifications()
  await vitest.cache._dependencies.read()

  const graphs = new Map<DevEnvironment, Map<TestProject, ModuleGraph>>()
  const getGraph = ({ project, environment }: ExplainTarget) => {
    let projects = graphs.get(environment)
    if (!projects) {
      graphs.set(environment, (projects = new Map()))
    }
    let graph = projects.get(project)
    if (!graph) {
      projects.set(project, (graph = new ModuleGraph(project, environment)))
    }
    return graph
  }

  const setupFindings = new Map<string, Map<string, Finding>>()
  const addSetupFindings = (project: string, findings: Finding[]) => {
    const previous = setupFindings.get(project) ?? new Map<string, Finding>()
    findings.forEach((finding) => {
      const key = getFindingKey(finding)
      // the same files are loaded in every Vite environment
      if (!previous.has(key)) {
        previous.set(key, finding)
      }
    })
    setupFindings.set(project, previous)
  }

  const reports: FileReport[] = []
  for (const file of new Set(files)) {
    if (!existsSync(file)) {
      reports.push({
        file,
        type: 'source',
        error: 'The file does not exist.',
        recorded: false,
        projects: [],
      })
      continue
    }
    const { type, recorded, targets } = await resolveTargets(vitest, file)
    const projects: ProjectReport[] = []
    for (const target of targets) {
      const { report, setup } = await explainInProject(
        file,
        type,
        target,
        getGraph(target),
        options,
      )
      projects.push(report)
      addSetupFindings(target.project.name, setup)
    }
    reports.push({ file, type, recorded, projects })
  }
  const setup = Array.from(setupFindings, ([project, findings]) => ({
    project,
    findings: Array.from(findings.values()),
  })).filter(({ findings }) => findings.length)
  return { files: reports, shared: getSharedFindings(reports), setup }
}

async function resolveTargets(
  vitest: Vitest,
  file: string,
): Promise<{ type: FileReport['type']; recorded: boolean; targets: ExplainTarget[] }> {
  const specs = vitest.getModuleSpecifications(file).filter((spec) => spec.pool !== 'typescript')
  if (specs.length) {
    const targets = await Promise.all(
      specs.map(async (spec) => ({
        project: spec.project,
        environment: await getSpecificationViteEnvironment(spec),
      })),
    )
    return { type: 'test', recorded: false, targets }
  }

  const type = getPackage(file) ? 'dependency' : 'source'
  const recorded = await getRecordedTargets(vitest, file)
  if (recorded.length) {
    return { type, recorded: true, targets: recorded }
  }
  return {
    type,
    recorded: false,
    targets: vitest.projects.map((project) => ({
      project,
      environment: getProjectViteEnvironment(
        project,
        project.config.browser.enabled ? undefined : project.config.environment,
      ),
    })),
  }
}

async function getRecordedTargets(vitest: Vitest, file: string): Promise<ExplainTarget[]> {
  const targets: ExplainTarget[] = []
  for (const project of vitest.projects) {
    const dependencies = vitest.cache._dependencies.get(project)
    const index = dependencies?.moduleIndex.get(file)
    if (!dependencies || index === undefined) {
      continue
    }
    const testFiles = new Map<DevEnvironment, number>()
    for (const [testFile, { deps }] of dependencies.files) {
      if (!deps.includes(index)) {
        continue
      }
      const spec = vitest
        .getModuleSpecifications(resolve(vitest.config.root, testFile))
        .find((spec) => spec.project === project && spec.pool !== 'typescript')
      // the test file was removed since it was recorded
      if (!spec) {
        continue
      }
      const environment = await getSpecificationViteEnvironment(spec)
      testFiles.set(environment, (testFiles.get(environment) ?? 0) + 1)
    }
    testFiles.forEach((count, environment) => {
      targets.push({ project, environment, testFiles: count })
    })
  }
  return targets
}

async function explainInProject(
  file: string,
  type: FileReport['type'],
  { project, environment, testFiles }: ExplainTarget,
  graph: ModuleGraph,
  options: ExplainOptions,
): Promise<{ report: ProjectReport; setup: Finding[] }> {
  const report: ProjectReport = {
    project: project.name,
    viteEnvironment: environment.name,
    browser: project.config.browser.enabled,
    external: false,
    testFiles,
    modules: { total: 0, inlined: 0, external: 0 },
    setupModules: 0,
    findings: [],
    imports: [],
  }
  if (project.config.experimental.viteModuleRunner === false) {
    report.error =
      'The project disables `experimental.viteModuleRunner`, so Node.js loads the modules and Vitest does not know how they are processed.'
    return { report, setup: [] }
  }

  const module = await graph.load(file)
  if (module.error) {
    report.error = module.error
    return { report, setup: [] }
  }
  report.reason = await graph.getExternalizeReason(file)
  if (module.external) {
    report.external = true
    return { report, setup: [] }
  }

  const setupFiles = project.config.setupFiles
  const setupModules = await Promise.all(setupFiles.map((setupFile) => graph.load(setupFile)))
  const replaced = new Set([...setupModules.flatMap((m) => [...m.replaced]), ...module.replaced])
  for (const { id } of module.imports.filter((imported) => imported.implicit)) {
    replaced.delete(getMockKey(id))
  }
  // a mock only applies to the modules loaded after it, so setup files load the original
  await graph.walk(setupFiles, new Set())
  await graph.walk([file], replaced)

  const root = project.config.root
  const loadedBySetup = graph.reach(setupFiles, new Set())
  const loadedByFile = graph.reach([file], replaced)
  const getLoaded: FindingsContext['getLoaded'] = (resolveImport) =>
    new Set([
      ...graph.reach(setupFiles, new Set(), resolveImport),
      ...graph.reach([file], replaced, resolveImport),
    ])
  const loaded = new Set([...loadedBySetup, ...loadedByFile])

  const isExternal = (id: string) => !!graph.get(id)?.external
  const external = Array.from(loadedByFile).filter(isExternal).length
  const total = loadedByFile.size - 1
  report.modules = { total, inlined: total - external, external }
  report.setupModules = loadedBySetup.size

  const locations = graph.getLocations(file)
  report.imports = module.imports
    .filter((imported) => !imported.implicit)
    .map((imported): ImportReport => {
      const { id, dynamic, names } = imported
      const mocked = replaced.has(getMockKey(id))
      const loads = graph.reach([id], replaced)
      loads.delete(file)
      return {
        id,
        ...locations.get(id),
        dynamic,
        names,
        external: isExternal(id),
        mocked,
        loadedBySetup: loadedBySetup.has(id),
        loads: mocked ? 0 : loads.size,
        onlyHere: mocked
          ? 0
          : loaded.size -
            getLoaded((importer, current) =>
              importer === module && current === imported ? [] : [current.id],
            ).size,
      }
    })
    .sort((a, b) => b.loads - a.loads || (a.line ?? 0) - (b.line ?? 0))

  const setup = await collectSetupFindings({
    graph,
    root,
    replaced: new Set(),
    loaded: loadedBySetup,
    setupFiles,
    getLoaded: (resolveImport) => graph.reach(setupFiles, new Set(), resolveImport),
  })
  const findings = await collectFindings({
    graph,
    module,
    isTest: type === 'test',
    root,
    replaced,
    loaded,
    setupFiles,
    getLoaded,
  })
  const setupKeys = new Set(setup.map(getFindingKey))
  report.findings = findings.filter((finding) => !setupKeys.has(getFindingKey(finding)))

  if (options.why) {
    report.why = await explainWhy(options.why, file, graph, setupFiles, replaced)
  }
  if (options.code) {
    report.code = module.code
  }
  return { report, setup }
}

async function explainWhy(
  target: string,
  file: string,
  graph: ModuleGraph,
  setupFiles: string[],
  replaced: Set<string>,
): Promise<WhyReport> {
  const path = resolve(target)
  const id = existsSync(path) ? path : await graph.resolve(target, file)
  const matches = (moduleId: string) =>
    moduleId === target ||
    (id != null && getMockKey(moduleId) === getMockKey(id)) ||
    getPackage(moduleId)?.name === target

  const toChain = (ids: string[]): WhyReport['chain'] =>
    ids.map((id, index) => {
      const next = ids[index + 1]
      return { id, line: next ? graph.getLocations(id).get(next)?.line : undefined }
    })

  const chain = graph.findChain(file, replaced, matches)
  if (chain) {
    const mocked = replaced.has(getMockKey(chain.at(-1)!))
    return {
      target,
      status: mocked ? 'mocked' : 'loaded',
      setupFile: false,
      chain: toChain(chain),
    }
  }
  for (const setupFile of setupFiles) {
    const chain = matches(setupFile) ? [setupFile] : graph.findChain(setupFile, new Set(), matches)
    if (chain) {
      return { target, status: 'loaded', setupFile: true, chain: toChain(chain) }
    }
  }
  return { target, status: 'not-loaded', setupFile: false, chain: [] }
}

function getSharedFindings(files: FileReport[]): SharedFinding[] {
  const shared = new Map<string, SharedFinding>()
  for (const { file, projects } of files) {
    for (const current of projects.flatMap((project) => project.findings)) {
      const { code, message } = current
      const key = getFindingKey(current)
      const finding = shared.get(key)
      if (!finding) {
        shared.set(key, { code, message, files: [file] })
      } else if (!finding.files.includes(file)) {
        finding.files.push(file)
      }
    }
  }
  return Array.from(shared.values())
    .filter((finding) => finding.files.length > 1)
    .sort((a, b) => b.files.length - a.files.length)
}

function getFindingKey({ code, cause }: Finding): string {
  return `${code}:${cause}`
}
