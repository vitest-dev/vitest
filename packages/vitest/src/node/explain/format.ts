import type { ExternalizeReason } from '../resolver'
import type { Finding } from './findings'
import type { ExplainReport, FileReport, ProjectReport, WhyReport } from './report'
import c from 'tinyrainbow'
import { formatTime } from '../reporters/renderers/utils'
import { MIN_AVOIDABLE_MODULES } from './findings'
import { getDisplayPath, plural } from './utils'

const MAX_IMPORTS = 10
const MAX_FINDINGS = 10
/** Import tables of many files are too long to be useful. */
const MAX_FILES_WITH_IMPORTS = 5

const reasons: Record<ExternalizeReason, string> = {
  builtin: 'built into Node.js',
  url: 'imported by a URL',
  'server.deps.inline': 'matches server.deps.inline',
  'setup-file': 'setup file',
  'server.deps.external': 'matches server.deps.external',
  'optimized-dependency': 'bundled by the dependency optimizer',
  'always-inlined': 'this file type is always inlined',
  'node-module': 'a dependency that Node.js can import',
  'not-node-compatible': 'a dependency that Node.js cannot import',
  source: 'source file',
}

const inlinedByDefault = new Set<ExternalizeReason>(['source', 'always-inlined'])

/** Findings about broken code, the others only make it slower or harder to debug. */
const problems = new Set<Finding['code']>(['transform-failed', 'mock-unresolved', 'mock-unused'])

// a path with a directory, or a file name with a line
const PATH_RE =
  /(?<![\w'"`/.])(?:\.{0,2}\/)?(?:(?:[\w@.+-]+\/)+[\w@.+-]*\w(?::\d+)?|[\w@+-][\w@.+-]*\.\w+:\d+)/g

const separator = ' · '

export function formatExplainReport(report: ExplainReport, root: string): string {
  const { files, shared, setup } = report
  const showImports = files.length <= MAX_FILES_WITH_IMPORTS
  const parts: string[] = []
  if (files.length > 1) {
    parts.push(c.bold(plural(files.length, 'file')))
  }
  if (shared.length) {
    const lines = shared.slice(0, MAX_FINDINGS).flatMap(({ code, message, files: affected }) => {
      const paths = affected.map((file) => c.cyan(getDisplayPath(root, file)))
      return [
        `- ${formatCode(code)} ${highlightPaths(message)}`,
        `  ${c.dim(`in ${affected.length} of ${files.length} files:`)} ${paths.join(', ')}`,
      ]
    })
    parts.push([c.bold('Shared findings'), ...lines].join('\n'))
  }
  for (const file of files) {
    parts.push(formatFile(file, root, files.length > 1, showImports))
  }
  const isFocused = files.some(({ projects }) =>
    projects.some((project) => project.why || project.code != null),
  )
  if (!isFocused) {
    for (const { project, findings } of setup) {
      const name = project ? ` ${c.dim('in project')} "${project}"` : ''
      parts.push(`${c.bold('Setup files')}${name}\n${formatFindingsList(findings)}`)
    }
  }
  if (!showImports) {
    parts.push(
      c.dim(`Imports are not shown for more than ${MAX_FILES_WITH_IMPORTS} files, use --json.`),
    )
  }
  return parts.join('\n\n')
}

function formatFile(
  report: FileReport,
  root: string,
  separate: boolean,
  showImports: boolean,
): string {
  const path = getDisplayPath(root, report.file)
  const name = c.bold(c.cyan(path))
  const title = separate ? `${c.dim('══')} ${name} ${c.dim('══')}` : name
  if (report.error) {
    return `${title}\n${formatError(report.error)}`
  }
  const { projects } = report
  const several = projects.length > 1
  const details = [report.type === 'dependency' ? 'dependency' : `${report.type} file`]
  if (several) {
    const names = new Set(projects.map(({ project }) => project || 'root'))
    details.push(`${plural(names.size, 'project')}: ${Array.from(names).join(', ')}`)
  }
  if (report.recorded) {
    details.push('only projects with recorded tests that load it')
  }
  return [
    `${title}\n${c.dim(details.join(separator))}`,
    ...projects.map((project) => {
      const content = formatProject(project, path, root, several, showImports)
      if (!several) {
        return content
      }
      const name = c.bold(project.project || 'root')
      return `${c.dim('──')} ${name} ${c.dim(`(${project.viteEnvironment}) ──`)}\n${content}`
    }),
  ].join('\n\n')
}

function formatProject(
  report: ProjectReport,
  path: string,
  root: string,
  hasTitle: boolean,
  showImports: boolean,
): string {
  if (report.error) {
    return formatError(report.error)
  }
  const parts = [formatStatus(report, root, hasTitle)]
  if (report.external) {
    return parts.join('\n\n')
  }
  if (report.why) {
    parts.push(formatWhy(report.why, root))
  }
  if (report.code != null) {
    parts.push(`${c.bold('Transformed code')}\n${report.code.trim()}`)
  }
  if (report.why || report.code != null) {
    return parts.join('\n\n')
  }
  parts.push(formatFindings(report))
  if (showImports && report.imports.length) {
    parts.push(formatImports(report, path, root))
  }
  return parts.join('\n\n')
}

function formatStatus(report: ProjectReport, root: string, hasTitle: boolean): string {
  const { modules, reason, external, testFiles } = report
  const status = [external ? c.magenta('external') : c.green('inlined')]
  // files outside of `node_modules` are inlined unless the config says otherwise
  if (reason && (external || !inlinedByDefault.has(reason))) {
    status[0] += c.dim(` (${reasons[reason]})`)
  }
  if (!hasTitle) {
    if (report.project) {
      status.push(`${c.dim('project')} "${report.project}"`)
    }
    status.push(`${c.dim('vite environment')} "${report.viteEnvironment}"`)
  }
  if (testFiles != null) {
    status.push(`${c.dim('loaded by')} ${plural(testFiles, 'recorded test file')}`)
  }

  const lines = [status.join(c.dim(separator))]
  if (external) {
    lines.push('Node.js loads the file and its imports, plugins and mocks do not apply to them.')
    return lines.join('\n')
  }
  const loads = [
    c.dim('loads ') +
      c.bold(plural(modules.total, 'module')) +
      c.dim(`: ${modules.inlined} inlined, ${modules.external} external`),
  ]
  if (report.setupModules) {
    loads.push(`${c.dim('setup files load')} ${plural(report.setupModules, 'module')}`)
  }
  lines.push(loads.join(c.dim(separator)))
  const { time, timeError } = report
  if (time) {
    const times = [`${c.dim('takes')} ${c.bold(formatTime(time.total))}`]
    times.push(`${c.dim('own code')} ${formatTime(time.own)}`)
    if (time.setup != null) {
      times.push(`${c.dim('setup files')} ${formatTime(time.setup)}`)
    }
    times.push(`${c.dim('measured with')} ${c.cyan(getDisplayPath(root, time.testFile))}`)
    lines.push(times.join(c.dim(separator)))
  } else if (timeError) {
    lines.push(`${c.yellow('not measured:')} ${highlightPaths(timeError)}`)
  }
  if (report.browser) {
    lines.push(
      c.dim('Browser mode: imports are resolved on the server, the browser can load other files.'),
    )
  }
  return lines.join('\n')
}

function formatFindings({ findings }: ProjectReport): string {
  if (!findings.length) {
    return c.green('No findings')
  }
  return `${c.bold('Findings')}\n${formatFindingsList(findings)}`
}

function formatFindingsList(findings: Finding[]): string {
  const blocks = findings
    .slice(0, MAX_FINDINGS)
    .map(({ code, message, details, suggestion }, index) => {
      const lines = [
        `${c.dim(`${index + 1}.`)} ${formatCode(code)} ${c.bold(highlightPaths(message))}`,
        ...details.map((detail) => `   ${highlightPaths(detail).replaceAll('\n', '\n   ')}`),
      ]
      if (suggestion) {
        lines.push(`   ${c.green(`Try: ${suggestion}`)}`)
      }
      return lines.join('\n')
    })
  if (findings.length > MAX_FINDINGS) {
    blocks.push(c.dim(`${findings.length - MAX_FINDINGS} more, use --json to see all`))
  }
  return blocks.join('\n\n')
}

function formatImports({ imports, time }: ProjectReport, path: string, root: string): string {
  const rows = imports.slice(0, MAX_IMPORTS).map((imported) => {
    const { external, dynamic, mocked, loadedBySetup, line } = imported
    const notes = [
      external && 'external',
      dynamic && 'dynamic',
      mocked && 'mocked, not loaded',
      loadedBySetup && 'already loaded by setup files',
    ].filter((note) => !!note)
    const target = getDisplayPath(root, imported.id)
    return {
      cells: [
        `${path}${line ? `:${line}` : ''}`,
        imported.specifier ?? (dynamic ? 'import(...)' : '(added by a plugin)'),
        mocked ? '-' : formatCount(imported.loads, imported.time),
        mocked ? '-' : formatCount(imported.onlyHere, imported.onlyHereTime),
      ],
      onlyHere: imported.onlyHere,
      target: external ? c.magenta(target) : c.cyan(target),
      notes: notes.length ? c.dim(` (${notes.join(', ')})`) : '',
    }
  })
  const header = ['Imports', '', 'loads', 'only here']
  const widths = header.map((title, column) =>
    Math.max(title.length, ...rows.map(({ cells }) => cells[column].length)),
  )
  // escape codes have a length, so the cells are padded before they are colored
  const pad = (cells: string[]) =>
    cells.map((cell, column) =>
      column < 2 ? cell.padEnd(widths[column]) : cell.padStart(widths[column]),
    )

  const [title, empty, ...titles] = pad(header)
  const lines = [
    [c.bold(title), empty, ...titles.map((title) => c.dim(title)), c.dim('resolved to')].join('  '),
    ...rows.map(({ cells, onlyHere, target, notes }) => {
      const [location, specifier, loads, avoidable] = pad(cells)
      const colorAvoidable =
        onlyHere >= MIN_AVOIDABLE_MODULES ? c.yellow : onlyHere ? String : c.dim
      return [
        c.dim(location),
        specifier,
        loads,
        colorAvoidable(avoidable),
        `${target}${notes}`,
      ].join('  ')
    }),
  ]
  if (imports.length > MAX_IMPORTS) {
    lines.push(c.dim(`${imports.length - MAX_IMPORTS} more, use --json to see all`))
  }
  lines.push(
    c.dim(
      time
        ? '"only here": what you save by removing the import. Measured once, without transforms'
        : '"only here": modules that are not loaded if you remove the import',
    ),
  )
  return lines.join('\n')
}

function formatWhy({ target, status, setupFile, chain }: WhyReport, root: string): string {
  if (status === 'not-loaded') {
    return [
      c.bold(`${target} is not loaded.`),
      c.dim(
        'Type-only imports are removed, and imports with a computed path or inside external modules are not visible.',
      ),
    ].join('\n')
  }
  const title =
    status === 'mocked'
      ? `${target} is mocked, so the original is not loaded. It is imported by:`
      : `${target} is loaded${setupFile ? ' by a setup file' : ''}:`
  const lines = chain.map(({ id, line }, index) => {
    const path = c.cyan(`${getDisplayPath(root, id)}${line ? `:${line}` : ''}`)
    return index === 0 ? path : `${'  '.repeat(index - 1)}${c.dim('└')} ${path}`
  })
  return [c.bold(title), ...lines].join('\n')
}

function formatError(message: string): string {
  return `${c.red(c.bold('Error:'))} ${message}`
}

function formatCode(code: Finding['code']): string {
  return problems.has(code) ? c.red(`[${code}]`) : c.yellow(`[${code}]`)
}

function highlightPaths(text: string): string {
  return text.replace(PATH_RE, (path) => c.cyan(path))
}

function formatCount(count: number, time: number | undefined): string {
  return time == null ? String(count) : `${count} (${formatTime(time)})`
}
