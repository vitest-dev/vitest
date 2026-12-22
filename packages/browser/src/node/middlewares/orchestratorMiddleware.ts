import type { Connect } from 'vite'
import type { ParentBrowserProject } from '../projectParent'
import { resolveOrchestrator } from '../serverOrchestrator'
import { allowIframes, disableCache } from './utils'

export function createOrchestratorMiddleware(
  parentServer: ParentBrowserProject,
): Connect.NextHandleFunction {
  return async function vitestOrchestratorMiddleware(req, res, next) {
    if (!req.url) {
      return next()
    }
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname !== parentServer.prefixOrchestratorUrl) {
      return next()
    }

    let html: string | undefined
    try {
      html = await resolveOrchestrator(parentServer, url, res)
    } catch (error: any) {
      const sessionId = url.searchParams.get('sessionId')
      const session = sessionId && parentServer.vitest._browserSessions.getSession(sessionId)
      if (session) {
        session.fail(error)
      }
      return next(error)
    }
    if (html) {
      disableCache(res)
      allowIframes(res)

      res.write(html, 'utf-8')
      res.end()
      return
    }
    res.statusCode = 404
    res.end('Not found')
  }
}
