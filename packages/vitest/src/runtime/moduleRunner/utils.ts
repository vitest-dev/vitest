import type { WorkerGlobalState } from '../../types/worker'
import { isBareImport } from '@vitest/utils/helpers'

// copied from vite
// https://github.com/vitejs/vite/blob/4417b4f305623b2850bd6ae6553834c017694672/packages/vite/src/shared/utils.ts
// https://github.com/vitejs/vite/blob/4417b4f305623b2850bd6ae6553834c017694672/packages/vite/src/node/utils.ts
const postfixRE = /[?#].*$/
const trailingSeparatorRE = /[?&]$/

function cleanUrl(url: string): string {
  return url.replace(postfixRE, '')
}
function splitFileAndPostfix(path: string): { file: string; postfix: string } {
  const file = cleanUrl(path)
  return { file, postfix: path.slice(file.length) }
}

export function injectQuery(url: string, queryToInject: string): string {
  const { file, postfix } = splitFileAndPostfix(url)
  return `${file}?${queryToInject}${postfix[0] === '?' ? `&${postfix.slice(1)}` : /* hash only */ postfix}`
}

export function removeQuery(url: string, queryToRemove: string): string {
  return url
    .replace(new RegExp(`([?&])${queryToRemove}(?:&|$)`), '$1')
    .replace(trailingSeparatorRE, '')
}

// Vite fails with "Failed to load url" if a module cannot be resolved
export function toModuleNotFoundError(
  cause: any,
  id: string,
  importer: string | undefined,
): unknown {
  if (
    (typeof cause === 'object' && cause != null && cause.code === 'ERR_LOAD_URL') ||
    (typeof cause?.message === 'string' && cause.message.includes('Failed to load url')) ||
    (typeof cause?.message === 'string' && cause.message.startsWith("Cannot find module '"))
  ) {
    const error = new Error(
      `Cannot find ${isBareImport(id) ? 'package' : 'module'} '${id}'${importer ? ` imported from ${importer}` : ''}`,
      { cause },
    ) as Error & { code: string }
    error.code = 'ERR_MODULE_NOT_FOUND'
    return error
  }
  return cause
}

// the server keeps the modules of each module loader until it closes, the worker
// does not wait for an answer because the pool does not answer while it stops
export function closeModuleGraph(rpc: WorkerGlobalState['rpc'], session: string): void {
  rpc.closeModuleGraph.asEvent(session).catch(() => {})
}
