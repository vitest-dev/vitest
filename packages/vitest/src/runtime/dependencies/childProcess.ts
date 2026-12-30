import type { DependencyRecorder } from './recorder'
import childProcess, { ChildProcess } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { fileURLToPath } from 'node:url'
import { slash } from '@vitest/utils/helpers'
import { resolve } from 'pathe'
import { isInside, observe } from './observe'

/**
 * The files that a program reads are unknown, so a test that launches one depends on any file,
 * unless the program runs outside of the roots and does not receive a path to them.
 */
export function trackChildProcesses(recorder: DependencyRecorder, roots: string[]): void {
  const inheritedEnv = { ...process.env }

  const includesRoot = (value: string) => {
    const path = slash(value)
    return roots.some((root) => path.includes(root))
  }

  const launch = (args: string[], cwd: unknown, env: Iterable<[string, unknown]>) => {
    if (
      roots.some((root) => isInside(root, resolveCwd(cwd))) ||
      args.some((arg) => includesRoot(arg))
    ) {
      recorder.recordAnyFile()
      return
    }
    for (const [name, value] of env) {
      if (value !== inheritedEnv[name] && includesRoot(String(value))) {
        recorder.recordAnyFile()
        return
      }
    }
  }

  const onError = () => recorder.recordAnyFile()

  // every asynchronous method of `node:child_process` calls it
  observe(
    ChildProcess.prototype,
    'spawn',
    ([options]) => {
      const { args, cwd, envPairs } = options as {
        args: string[]
        cwd?: unknown
        envPairs: string[]
      }
      launch(
        args,
        cwd,
        envPairs.map((pair) => {
          const index = pair.indexOf('=')
          return [pair.slice(0, index), pair.slice(index + 1)]
        }),
      )
    },
    onError,
  )

  for (const name of ['spawnSync', 'execSync', 'execFileSync']) {
    observe(
      childProcess,
      name,
      ([command, ...rest]) => {
        const args = Array.isArray(rest[0]) ? rest[0].map(String) : []
        const options = rest.find(isOptions)
        launch(
          [String(command), ...args],
          options?.cwd,
          Object.entries(options?.env ?? process.env),
        )
      },
      onError,
    )
  }

  syncBuiltinESMExports()
}

function isOptions(value: unknown): value is { cwd?: unknown; env?: object } {
  return typeof value === 'object' && value != null && !Array.isArray(value)
}

function resolveCwd(cwd: unknown): string {
  if (cwd == null) {
    return resolve(process.cwd())
  }
  const path = String(cwd)
  return resolve(path.startsWith('file:') ? fileURLToPath(path) : path)
}
