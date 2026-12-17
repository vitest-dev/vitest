import type { SerializedConfig } from '../../runtime/config'
import { realpathSync } from 'node:fs'
import module from 'node:module'
import { pathToFileURL } from 'node:url'

type PreBundledHappyDom = NonNullable<SerializedConfig['experimental']['preBundledHappyDom']>

export function createInnerHappyDomImportError(id: string): Error {
  return new Error(
    `Cannot import "${id}" when \`experimental.preBundleEnvironment\` is enabled. ` +
      'The environment uses a bundled copy of happy-dom, so this file would be a second copy. ' +
      'Import from "happy-dom" instead, or disable the option.',
  )
}

export function isHappyDomFile(file: string, packageDir: string): boolean {
  return file.startsWith(packageDir) && !file.includes('/node_modules/', packageDir.length - 1)
}

interface Redirect {
  bundleUrl: string
  // the URLs below are lowercase on Windows, where paths can differ in letter case
  bundle: string
  entry: string
  packageDir: string
  packageJson: string
}

const isWindows = process.platform === 'win32'
const normalizeUrl = (url: string) => (isWindows ? url.toLowerCase() : url)
let redirect: Redirect | undefined
let hooksRegistered = false

export function loadHappyDom(): Promise<typeof import('happy-dom')> {
  // Vitest and the project can resolve different installations of happy-dom.
  return redirect ? import(redirect.bundleUrl) : import('happy-dom')
}

export function redirectHappyDomImports(preBundled: PreBundledHappyDom | undefined): void {
  redirect = preBundled && createRedirect(preBundled)
  if (!redirect || hooksRegistered) {
    return
  }
  hooksRegistered = true
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (!redirect) {
        return nextResolve(specifier, context)
      }
      const result = nextResolve(specifier, context)
      let url = normalizeUrl(result.url)
      if (url === redirect.bundle) {
        return url === result.url ? result : { ...result, url: redirect.bundleUrl }
      }
      // createRequire can preserve the caller's casing on a case-insensitive volume.
      if (
        !isWindows &&
        (specifier === 'happy-dom' || specifier.startsWith('happy-dom/')) &&
        url.startsWith('file:') &&
        !url.startsWith(redirect.packageDir) &&
        url.slice(0, redirect.packageDir.length).toLowerCase() === redirect.packageDir.toLowerCase()
      ) {
        try {
          url = pathToFileURL(realpathSync.native(new URL(url))).href
        } catch {
          // Other loaders can resolve a virtual file URL.
          return result
        }
      }
      if (url === redirect.packageJson || !isHappyDomFile(url, redirect.packageDir)) {
        return result
      }
      // The public import and require entries can be different files.
      if (
        specifier === 'happy-dom' ||
        (url === redirect.entry && !specifier.startsWith('happy-dom/'))
      ) {
        return { url: redirect.bundleUrl, format: 'module', shortCircuit: true }
      }
      throw createInnerHappyDomImportError(specifier)
    },
  })
}

function createRedirect({ file, entry, packageDir }: PreBundledHappyDom): Redirect {
  const bundleUrl = pathToFileURL(file).href
  const packageDirUrl = normalizeUrl(`${pathToFileURL(packageDir).href}/`)
  return {
    bundleUrl,
    bundle: normalizeUrl(bundleUrl),
    entry: normalizeUrl(pathToFileURL(entry).href),
    packageDir: packageDirUrl,
    packageJson: `${packageDirUrl}package.json`,
  }
}
