import type { Vitest } from './core'

export function getUiUrl(ctx: Vitest): URL | undefined {
  const resolvedUrls = ctx.vite.resolvedUrls
  const origin = resolvedUrls?.local[0] ?? resolvedUrls?.network[0]
  if (!origin || !ctx.config._apiRequested || !ctx.config.ui) {
    return
  }
  const url = new URL(ctx.config.uiBase, origin)
  url.searchParams.set('token', ctx.config.api.token)
  return url
}
