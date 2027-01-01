import type { Connect } from 'vite'
import type { ParentBrowserProject } from '../projectParent'
import { isAbsolute } from 'pathe'
import { markExplicitImport } from '../utils'

/**
 * Serves a module that imports a file or a package by its id,
 * so the browser doesn't need to know how the server builds URLs.
 *
 * Stack traces point to the chunk if the file is bundled. The tests read their
 * location while the file is loading, so the chunk is known before that.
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

    const code = await resolveImport(browserServer, id, searchParams.get('version')).then(
      ({ url, chunkUrl }) =>
        `export const chunkUrl = ${JSON.stringify(chunkUrl)}\n` +
        `export const load = () => import(${JSON.stringify(url)})`,
      (error: Error) => `throw new Error(${JSON.stringify(error.message)})`,
    )
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Content-Type', 'text/javascript')
    res.end(code)
  }
}

async function resolveImport(
  browserServer: ParentBrowserProject,
  id: string,
  version: string | null,
): Promise<{ url: string; chunkUrl?: string }> {
  const environment = browserServer.vite.environments.client
  if (environment.bundledDev) {
    await browserServer.waitForBundle()
    const chunkUrl = await browserServer.resolveBundledEntryUrl(id)
    if (!chunkUrl) {
      throw new Error(
        `Cannot import "${id}" because it is not an entry point of the bundle. Restart Vitest to bundle new files.`,
      )
    }
    return { url: version ? `${chunkUrl}?browserv=${version}` : chunkUrl, chunkUrl }
  }
  // the runtime finds test files in stack traces by their full path
  if (version) {
    const prefix = /^\w:/.test(id) ? '/@fs/' : ''
    return { url: `${prefix}${id}?browserv=${version}` }
  }
  const resolvedId = isAbsolute(id) ? id : (await environment.pluginContainer.resolveId(id))?.id
  if (!resolvedId) {
    throw new Error(`Cannot find module "${id}"`)
  }
  return { url: markExplicitImport(browserServer.toUrl(resolvedId)) }
}
