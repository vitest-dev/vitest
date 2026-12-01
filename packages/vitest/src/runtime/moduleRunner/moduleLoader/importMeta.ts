import type { ModuleRunnerImportMeta } from 'vite/module-runner'
import { pathToFileURL } from 'node:url'
import { dirname } from 'pathe'

const isWindows = process.platform === 'win32'

/**
 * The `import.meta` of a module that the module loader runs, like the one of Node.
 */
export function createImportMeta(
  modulePath: string,
  env: ModuleRunnerImportMeta['env'],
): ModuleRunnerImportMeta {
  // unlike the global `URL`, `pathToFileURL` keeps working when a test stubs `URL`
  const href = pathToFileURL(modulePath).href
  const directory = dirname(modulePath)
  const meta = {
    url: href,
    filename: isWindows ? toWindowsPath(modulePath) : modulePath,
    dirname: isWindows ? toWindowsPath(directory) : directory,
    env,
    main: false,
    resolve(id: string, parent?: string) {
      return import.meta.resolve(id, parent ?? href)
    },
    glob() {
      throw new Error(
        '[vitest] "import.meta.glob" is statically replaced during file transformation. Make sure to reference it by the full name.',
      )
    },
  }
  // like in Node, `Object.keys(import.meta)` lists only the keys of Node
  Object.defineProperty(meta, 'env', { enumerable: false })
  Object.defineProperty(meta, 'glob', { enumerable: false })
  return meta
}

function toWindowsPath(path: string) {
  return path.replace(/\//g, '\\')
}
