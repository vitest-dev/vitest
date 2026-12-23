import { pathToFileURL } from 'node:url'
import { splitFileAndPostfix, unwrapId } from '@vitest/utils/helpers'
import { join, normalize } from 'pathe'
import { distDir } from '../../paths'

const platform = process.platform
const bareVitestRegexp = /^@?vitest(?:\/|$)/
const normalizedDistDir = normalize(distDir)
const relativeIds: Record<string, string> = {}
const externalizeMap = new Map<string, string>()

function getRelativeDistDir(root: string): string {
  const normalizedRoot = normalize(root).replace(/\/+$/, '') || '/'
  const rootPrefix = normalizedRoot === '/' ? normalizedRoot : `${normalizedRoot}/`
  return normalizedDistDir.startsWith(rootPrefix)
    ? normalizedDistDir.slice(normalizedRoot.length)
    : ''
}

// all Vitest imports always need to be externalized
export function getCachedVitestImport(
  id: string,
  root: string,
): null | { externalize: string; type: 'module' } {
  if (id.startsWith('/@fs/') || id.startsWith('\\@fs\\')) {
    id = id.slice(platform === 'win32' ? 5 : 4)
  }

  if (externalizeMap.has(id)) {
    return { externalize: externalizeMap.get(id)!, type: 'module' }
  }
  // always externalize Vitest because we import from there before running tests
  // so we already have it cached by Node.js
  const relativeRoot = relativeIds[root] ?? (relativeIds[root] = getRelativeDistDir(root))
  if (id.includes(distDir) || id.includes(normalizedDistDir)) {
    // absolute Windows paths are requested with the `/@id/` prefix
    const { file, postfix } = splitFileAndPostfix(unwrapId(id))
    // Vite resolves the Windows drive letter in upper case, but Node.js caches
    // modules by URL, so keep the drive letter Vitest itself was loaded with
    const path = file.startsWith(normalizedDistDir)
      ? distDir + file.slice(normalizedDistDir.length)
      : file
    const externalize = id.startsWith('file://') ? id : `${pathToFileURL(path)}${postfix}`
    externalizeMap.set(id, externalize)
    return { externalize, type: 'module' }
  }
  if (
    // "relative" to root path:
    // /node_modules/.pnpm/vitest/dist
    relativeRoot &&
    relativeRoot !== '/' &&
    id.startsWith(relativeRoot)
  ) {
    const { file, postfix } = splitFileAndPostfix(id)
    const path = join(root, file)
    const externalize = `${pathToFileURL(path)}${postfix}`
    externalizeMap.set(id, externalize)
    return { externalize, type: 'module' }
  }
  if (bareVitestRegexp.test(id)) {
    externalizeMap.set(id, id)
    return { externalize: id, type: 'module' }
  }
  return null
}
