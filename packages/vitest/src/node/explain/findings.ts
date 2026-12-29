import type { GraphModule, ModuleGraph, ResolveImport } from './graph'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'pathe'
import { isBuiltin } from '../../utils/modules'
import { getRootRelativePath } from '../cache/results'
import { formatTime } from '../reporters/renderers/utils'
import { getDisplayPath, getMockKey, getPackage, plural, sumTime } from './utils'

/** Fewer modules than this are not worth a change in the code. */
export const MIN_AVOIDABLE_MODULES = 10
const MIN_SETUP_MODULES = 50
const MIN_INLINED_PACKAGE_MODULES = 50
const MAX_BARRELS = 20
const MAX_LISTED = 3

export interface Finding {
  code:
    | 'transform-failed'
    | 'mock-unresolved'
    | 'mock-unused'
    | 'mock-loads-original'
    | 'barrel-import'
    | 'setup-imports'
    | 'inlined-package'
    | 'duplicate-package'
    | 'circular-import'
    | 'slow-module'
  /** The file or the package to change, the same in every file it affects. */
  cause: string
  message: string
  details: string[]
  suggestion?: string
  /** How many modules would not be loaded without the problem. */
  avoidableModules?: number
  /** How long it took to load these modules, in milliseconds. */
  avoidableTime?: number
}

interface SetupContext {
  graph: ModuleGraph
  root: string
  /** Modules that are never loaded because of a mock. */
  replaced: Set<string>
  /** All modules loaded by the entry points. */
  loaded: Set<string>
  setupFiles: string[]
  /** Same as `loaded`, but with a different result for some imports. */
  getLoaded: (resolveImport: ResolveImport) => Set<string>
  /** Only defined if the modules were measured. */
  getTime?: (id: string) => number | undefined
  slowThreshold: number
}

export interface FindingsContext extends SetupContext {
  module: GraphModule
  isTest: boolean
}

export async function collectFindings(context: FindingsContext): Promise<Finding[]> {
  const mocks = await findMockProblems(context)
  return [
    ...findFailedTransforms(context),
    ...mocks.filter((finding) => finding.avoidableModules == null),
    ...findCircularImport(context),
    ...findDuplicatePackages(context),
    ...sortByCost([
      ...mocks.filter((finding) => finding.avoidableModules != null),
      ...findBarrels(context, context.module.id),
      ...findSlowModules(context),
      ...(await findInlinedPackages(context)),
    ]),
  ]
}

export async function collectSetupFindings(context: SetupContext): Promise<Finding[]> {
  return [
    ...findFailedTransforms(context),
    ...findDuplicatePackages(context),
    ...sortByCost([
      ...findSetupImports(context),
      ...findBarrels(context),
      ...findSlowModules(context),
      ...(await findInlinedPackages(context)),
    ]),
  ]
}

function sortByCost(findings: Finding[]): Finding[] {
  return findings.sort(
    (a, b) =>
      (b.avoidableTime ?? 0) - (a.avoidableTime ?? 0) ||
      (b.avoidableModules ?? 0) - (a.avoidableModules ?? 0),
  )
}

function getAvoidable({ loaded, getTime }: SetupContext, loadedWithout: Set<string>) {
  const avoidable = Array.from(loaded).filter((id) => !loadedWithout.has(id))
  const time = sumTime(avoidable, getTime)
  return {
    avoidableModules: avoidable.length,
    avoidableTime: time,
    label: `${plural(avoidable.length, 'module')}${formatTimeNote(time)}`,
  }
}

function formatTimeNote(time: number | undefined): string {
  return time == null ? '' : ` (${formatTime(time)})`
}

function findFailedTransforms({ graph, loaded, root, setupFiles }: SetupContext): Finding[] {
  return Array.from(loaded).flatMap((id): Finding[] => {
    const error = graph.get(id)?.error
    if (!error) {
      return []
    }
    // a missing optional dependency is usually loaded in a try/catch block
    const isStatic =
      setupFiles.includes(id) ||
      Array.from(loaded).some((importer) =>
        graph.get(importer)?.imports.some((imported) => imported.id === id && !imported.dynamic),
      )
    if (!isStatic) {
      return []
    }
    return [
      {
        code: 'transform-failed',
        cause: id,
        message: `${getDisplayPath(root, id)} could not be transformed`,
        details: [error],
      },
    ]
  })
}

async function findMockProblems(context: FindingsContext): Promise<Finding[]> {
  const { graph, module, isTest, root, loaded, getLoaded } = context
  if (!isTest) {
    return []
  }
  const findings: Finding[] = []
  const source = readFileSync(module.id, 'utf-8')
  for (const mock of module.mocks) {
    if (mock.method !== 'mock') {
      continue
    }
    const { specifier } = mock
    const { line, isImport } = findMock(source, specifier)
    const location = `${getDisplayPath(root, module.id)}${line ? `:${line}` : ''}`
    const call = `vi.mock(${isImport ? `import('${specifier}')` : `'${specifier}'`}) at ${location}`
    const id = await graph.resolve(specifier, module.id)
    const target = getMockKey(id ?? specifier)
    const isTarget = (moduleId: string) => getMockKey(moduleId) === target
    const isImported = Array.from(loaded).some((importer) =>
      graph.get(importer)?.imports.some((imported) => !imported.implicit && isTarget(imported.id)),
    )
    if (!id) {
      if (!isImported && (specifier[0] === '.' || specifier[0] === '/')) {
        findings.push({
          code: 'mock-unresolved',
          cause: `${module.id}:${specifier}`,
          message: `${call} does not resolve to a file`,
          details: ['The path is relative to the file that calls `vi.mock`.'],
          suggestion: isImport
            ? undefined
            : "vi.mock(import('./path')), so TypeScript reports paths that do not exist",
        })
      }
      continue
    }
    if (!isImported) {
      findings.push({
        code: 'mock-unused',
        cause: `${module.id}:${specifier}`,
        message: `${call} has no effect`,
        details: describeUnusedMock(context, target),
      })
      continue
    }

    if (!mock.automock || context.replaced.has(target)) {
      continue
    }
    const { label, avoidableModules, avoidableTime } = getAvoidable(
      context,
      getLoaded((_, imported) => (isTarget(imported.id) ? [] : [imported.id])),
    )
    if (isWorthAvoiding(context, avoidableModules, avoidableTime)) {
      findings.push({
        code: 'mock-loads-original',
        cause: `${module.id}:${specifier}`,
        message: `${call} still loads the original module`,
        details: [
          `Without a factory, Vitest imports ${getDisplayPath(root, target)} to find its exports.`,
          `${label} would not be loaded with a factory.`,
        ],
        suggestion: `vi.mock(import('${specifier}'), () => ({ /* used exports */ }))`,
        avoidableModules,
        avoidableTime,
      })
    }
  }
  return findings
}

function describeUnusedMock(
  { graph, module, root, loaded }: FindingsContext,
  target: string,
): string[] {
  const details = [
    `It resolves to ${getDisplayPath(root, target)}, which no loaded module imports with a static path.`,
  ]
  if (getPackage(target) || isBuiltin(target)) {
    details.push(
      'If an external dependency imports it, the mock does not apply: Node.js loads external modules without Vitest.',
    )
    return details
  }
  // usually the mocked file is an index file, and the source imports its neighbour
  const directory = dirname(target)
  const siblings = Array.from(loaded).filter(
    (id) => dirname(id) === directory && id !== module.id && id !== target,
  )
  if (siblings.length <= MAX_LISTED) {
    for (const sibling of siblings) {
      const importers = listImporters(graph, root, loaded, sibling)
      details.push(
        `${getDisplayPath(root, sibling)} from the same directory is loaded by ${importers}.`,
      )
    }
  }
  return details
}

function findMock(source: string, specifier: string): { line?: number; isImport: boolean } {
  const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = source.match(
    new RegExp(`\\bmock(?:<[^\\n]*>)?\\(\\s*(import\\(\\s*)?(['"\`])${escaped}\\2`),
  )
  return {
    line: match ? source.slice(0, match.index).split('\n').length : undefined,
    isImport: !!match?.[1],
  }
}

function findBarrels(context: SetupContext, file?: string): Finding[] {
  const { graph, root, replaced, loaded, setupFiles, getLoaded } = context
  // importing from another file would bypass the mock
  const mocked = new Set(
    [...(file ? [file] : []), ...setupFiles].flatMap((id) =>
      Array.from(graph.get(id)?.mocked ?? []),
    ),
  )
  const barrels = Array.from(loaded)
    .filter((id) => {
      const barrel = graph.get(id)
      return (
        barrel &&
        id !== file &&
        !mocked.has(getMockKey(id)) &&
        !barrel.external &&
        !getPackage(id) &&
        (barrel.exportAll.length || Array.from(barrel.exports.values()).some((e) => !e.local))
      )
    })
    .map((id) => ({ id, loads: graph.reach([id], replaced).size }))
    .filter(({ loads }) => context.getTime || loads > MIN_AVOIDABLE_MODULES)
    .sort((a, b) => b.loads - a.loads)
    .slice(0, MAX_BARRELS)

  const findings: Finding[] = []
  for (const { id } of barrels) {
    const origins = new Map<string, string>()
    const importers = new Set<string>()
    const loadedDirectly = getLoaded((importer, imported) => {
      if (imported.id !== id || imported.dynamic || !imported.names) {
        return [imported.id]
      }
      const resolved = imported.names.map((name) => [name, graph.resolveExport(id, name)] as const)
      if (resolved.some(([, origin]) => !origin || origin === id)) {
        return [id]
      }
      importers.add(importer.id)
      resolved.forEach(([name, origin]) => origins.set(name, origin!))
      return resolved.map(([, origin]) => origin!)
    })
    const { label, avoidableModules, avoidableTime } = getAvoidable(context, loadedDirectly)
    if (!isWorthAvoiding(context, avoidableModules, avoidableTime)) {
      continue
    }
    const names = Array.from(origins.keys())
    const listed = listImporters(graph, root, importers, id)
    findings.push({
      code: 'barrel-import',
      cause: id,
      message: `${getDisplayPath(root, id)} loads ${label} that nothing else needs`,
      details: [
        `${plural(names.length, 'export')} used by ${listed}: ${limitList(names)}.`,
        'Check that the skipped modules have no side effects you rely on.',
      ],
      suggestion: `import ${limitList(
        names.map((name) => `${name} from ${getDisplayPath(root, origins.get(name)!)}`),
      )}`,
      avoidableModules,
      avoidableTime,
    })
  }
  return findings
}

function findSetupImports({ graph, root, loaded, setupFiles, getTime }: SetupContext): Finding[] {
  const time = sumTime(loaded, getTime)
  if (loaded.size < MIN_SETUP_MODULES) {
    return []
  }
  const imports = setupFiles
    .flatMap((setupFile) => graph.get(setupFile)?.imports ?? [])
    .map(({ id }) => ({ id, loads: graph.reach([id], new Set()).size }))
    .sort((a, b) => b.loads - a.loads)
    .slice(0, MAX_LISTED)
    .map(({ id, loads }) => `${getDisplayPath(root, id)} (${plural(loads, 'module')})`)
  return [
    {
      code: 'setup-imports',
      cause: setupFiles.join(),
      message: `setup files load ${plural(loaded.size, 'module')}${formatTimeNote(time)} before every test file`,
      details: [`Largest imports: ${imports.join(', ')}.`],
      suggestion: 'move imports that only some tests need out of the setup files',
      avoidableModules: loaded.size - setupFiles.length,
      avoidableTime: time,
    },
  ]
}

async function findInlinedPackages({ graph, loaded, getTime }: SetupContext): Promise<Finding[]> {
  const packages = new Map<string, string[]>()
  for (const id of loaded) {
    const name = !graph.get(id)?.external && getPackage(id)?.name
    if (name) {
      packages.set(name, [...(packages.get(name) ?? []), id])
    }
  }
  const findings: Finding[] = []
  for (const [name, ids] of packages) {
    if (ids.length < MIN_INLINED_PACKAGE_MODULES) {
      continue
    }
    const reason = await graph.getExternalizeReason(ids[0])
    const time = sumTime(ids, getTime)
    const inlinedByConfig = reason === 'server.deps.inline'
    findings.push({
      code: 'inlined-package',
      cause: name,
      message: `${name} is inlined and loads ${plural(ids.length, 'module')}${formatTimeNote(time)} one by one`,
      details: [
        inlinedByConfig
          ? 'It matches `server.deps.inline`.'
          : 'Node.js cannot import its files directly, so Vitest transforms them.',
      ],
      suggestion: inlinedByConfig
        ? 'remove it from `server.deps.inline`, or bundle it with `deps.optimizer`'
        : 'bundle it with `deps.optimizer`',
      avoidableModules: ids.length - 1,
      avoidableTime: time,
    })
  }
  return findings
}

function isWorthAvoiding(
  { slowThreshold }: SetupContext,
  modules: number,
  time: number | undefined,
): boolean {
  return modules >= MIN_AVOIDABLE_MODULES || (time != null && time >= slowThreshold)
}

function findSlowModules({ graph, root, loaded, getTime, slowThreshold }: SetupContext): Finding[] {
  return Array.from(loaded).flatMap((id): Finding[] => {
    const time = getTime?.(id)
    if (time == null || time < slowThreshold) {
      return []
    }
    const { external } = graph.get(id) ?? {}
    const importers = listImporters(graph, root, loaded, id)
    return [
      {
        code: 'slow-module',
        cause: id,
        message: `${getDisplayPath(root, id)} takes ${formatTime(time)} to load`,
        details: [
          external
            ? 'The time includes the dependencies that it imports.'
            : 'The time does not include its imports, only the code at the top level.',
          ...(importers ? [`Imported by ${importers}.`] : []),
        ],
        suggestion: external
          ? 'import a smaller entry point, import it only when it is needed, or mock it with a factory'
          : 'move the work into a function that runs when it is needed',
        avoidableModules: 1,
        avoidableTime: time,
      },
    ]
  })
}

function findDuplicatePackages({ loaded, root }: SetupContext): Finding[] {
  const packages = new Map<string, Set<string>>()
  for (const id of loaded) {
    const { name, directory } = getPackage(id) ?? {}
    if (name && directory) {
      packages.set(name, (packages.get(name) ?? new Set()).add(directory))
    }
  }
  return Array.from(packages)
    .filter(([, directories]) => directories.size > 1)
    .map(([name, directories]) => ({
      code: 'duplicate-package',
      cause: name,
      message: `${name} is loaded from ${directories.size} directories`,
      details: [
        ...Array.from(
          directories,
          (directory) => `${getRootRelativePath(root, directory)}${getVersion(directory)}`,
        ),
        'Every copy has its own state, and `instanceof` fails between them.',
      ],
      suggestion: `dedupe the installed versions, or add '${name}' to \`resolve.dedupe\``,
    }))
}

function getVersion(directory: string): string {
  try {
    const { version } = JSON.parse(readFileSync(resolve(directory, 'package.json'), 'utf-8'))
    return version ? ` (${version})` : ''
  } catch {
    return ''
  }
}

function findCircularImport({ graph, module, root, replaced }: FindingsContext): Finding[] {
  const chain = graph.findChain(module.id, replaced, (id) => id === module.id, false)
  if (!chain || chain.length < 3) {
    return []
  }
  return [
    {
      code: 'circular-import',
      cause: [...new Set(chain)].sort().join(),
      message: `${getDisplayPath(root, module.id)} imports itself through other modules`,
      details: [
        chain.map((id) => getDisplayPath(root, id)).join(' → '),
        'Exports can be undefined while the modules are evaluated.',
      ],
    },
  ]
}

function listImporters(
  graph: ModuleGraph,
  root: string,
  modules: Iterable<string>,
  id: string,
): string {
  const importers = Array.from(modules).filter((importer) =>
    graph.get(importer)?.imports.some((imported) => imported.id === id),
  )
  const listed = importers.slice(0, MAX_LISTED).map((importer) => {
    const line = graph.getLocations(importer).get(id)?.line
    return `${getDisplayPath(root, importer)}${line ? `:${line}` : ''}`
  })
  return limitList(listed, importers.length)
}

function limitList(items: string[], total = items.length): string {
  const listed = items.slice(0, MAX_LISTED)
  return `${listed.join(', ')}${total > listed.length ? ` and ${total - listed.length} more` : ''}`
}
