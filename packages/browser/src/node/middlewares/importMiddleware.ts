import type { Connect } from 'vite'
import type { ParentBrowserProject } from '../projectParent'
import { isAbsolute } from 'pathe'
import { markExplicitImport } from '../utils'

/**
 * Serves a module that imports a file or a package by its id,
 * so the browser doesn't need to know how the server builds URLs.
 */
export function createImportMiddleware(
  browserServer: ParentBrowserProject,
): Connect.NextHandleFunction {
  return async function vitestImportMiddleware(req, res, next) {
    if (!req.url?.startsWith('/__vitest_module__/import.js?')) {
      return next()
    }
    const { searchParams } = new URL(req.url, 'http://localhost')
    const id = searchParams.get('id')
    if (!id) {
      return next()
    }

    const code = await resolveImportUrl(browserServer, id, searchParams.get('version')).then(
      (url) => `export const module = await import(${JSON.stringify(url)})`,
      (error: Error) => `throw new Error(${JSON.stringify(error.message)})`,
    )
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Content-Type', 'text/javascript')
    res.end(code)
  }
}

async function resolveImportUrl(
  browserServer: ParentBrowserProject,
  id: string,
  version: string | null,
): Promise<string> {
  // the runtime finds test files in stack traces by their full path
  if (version) {
    const prefix = /^\w:/.test(id) ? '/@fs/' : ''
    return `${prefix}${id}?browserv=${version}`
  }
  const { pluginContainer } = browserServer.vite.environments.client
  const resolvedId = isAbsolute(id) ? id : (await pluginContainer.resolveId(id))?.id
  if (!resolvedId) {
    throw new Error(`Cannot find module "${id}"`)
  }
  return markExplicitImport(browserServer.toUrl(resolvedId))
}
