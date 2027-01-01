import type { PoolOptions } from 'vitest/node'

// Flags that attach a debugger (Environments have no debugger connection).
const DEBUG_FLAG = /^--inspect([-_](brk([-_]node)?|wait))?(=|$)/
// Flags that cannot run in a reused child process:
// - --no-node-snapshot: CreateEnvironment() needs the built-in snapshot of Node.js.
// - --process-timeout: Node.js counts from the start of the process, not per test file.
const UNSUPPORTED_FLAG = /^--(no[-_]node[-_]snapshot|process[-_]timeout)(=|$)/
const COMPILATION_CACHE_FLAG = /^--?compilation[-_]cache$/

/** Whether these worker options belong to a debugging session (use `forks` so the debugger attaches). */
export function isDebugging(poolOptions: PoolOptions): boolean {
  // Vitest serializes globalConfig.inspector to workers, and sets
  // openInMainProcess when a debugger (such as JetBrains/WebStorm) attaches
  // directly to the main process without passing --inspect flags.
  const inspector =
    poolOptions.project.globalConfig?.inspector ?? poolOptions.project.config?.inspector
  if (
    inspector?.enabled ||
    inspector?.openInMainProcess ||
    usesVsCodeDebugger(poolOptions.env.VSCODE_INSPECTOR_OPTIONS)
  ) {
    return true
  }
  const flags = [...splitNodeOptions(poolOptions.env.NODE_OPTIONS ?? ''), ...poolOptions.execArgv]
  return flags.some((arg) => DEBUG_FLAG.test(arg))
}

/** Returns the first Node.js flag that cannot be used with this pool, if any. */
export function findUnsupportedFlag(
  poolOptions: PoolOptions,
  coverage = false,
): string | undefined {
  const flags = [...splitNodeOptions(poolOptions.env.NODE_OPTIONS ?? ''), ...poolOptions.execArgv]
  return flags.find(
    (arg) => UNSUPPORTED_FLAG.test(arg) || (coverage && COMPILATION_CACHE_FLAG.test(arg)),
  )
}

// VS Code sets VSCODE_INSPECTOR_OPTIONS in integrated terminals when Auto
// Attach is enabled. In "onlyWithFlag" mode, its bootloader attaches only when
// an --inspect* flag is also present (which DEBUG_FLAG matches above).
function usesVsCodeDebugger(value: string | undefined): boolean {
  const own = value?.split(':::').findLast(Boolean)
  if (!own) {
    return false
  }
  try {
    const parsed: unknown = JSON.parse(own)
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      Reflect.get(parsed, 'autoAttachMode') !== 'onlyWithFlag'
    )
  } catch {
    return true
  }
}

/**
 * Splits NODE_OPTIONS like Node.js (`ParseNodeOptionsEnvVar` in
 * src/node_options.cc): spaces separate the options, a double quote anywhere
 * starts or ends a part that keeps its spaces, and in that part a backslash
 * escapes the next character.
 */
export function splitNodeOptions(value: string): string[] {
  const args: string[] = []
  let quoted = false
  let newArg = true
  for (let i = 0; i < value.length; i++) {
    let c = value[i]!
    if (c === '\\' && quoted) {
      // Node.js does not start with a backslash at the end.
      if (i + 1 === value.length) {
        break
      }
      c = value[++i]!
    } else if (c === ' ' && !quoted) {
      newArg = true
      continue
    } else if (c === '"') {
      quoted = !quoted
      continue
    }
    if (newArg) {
      args.push(c)
      newArg = false
    } else {
      args[args.length - 1] += c
    }
  }
  return args
}

/** The values of --import, NODE_OPTIONS first, as in Node.js. */
export function importFlags(nodeOptions: string, execArgv: string[]): string[] {
  const result: string[] = []
  for (const args of [splitNodeOptions(nodeOptions), execArgv]) {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!
      if (arg === '--') {
        break
      }
      if (arg === '--import' && i + 1 < args.length) {
        result.push(args[++i]!)
      } else if (arg.startsWith('--import=')) {
        result.push(arg.slice('--import='.length))
      }
    }
  }
  return result
}
