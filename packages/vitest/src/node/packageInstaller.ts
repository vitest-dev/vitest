import module, { createRequire } from 'node:module'
import url from 'node:url'
import { isPackageExists } from 'local-pkg'
import c from 'tinyrainbow'
import { isTTY } from '../utils/env'
import { withLabel } from './reporters/renderers/utils'

const __dirname = url.fileURLToPath(new URL('.', import.meta.url))

// `local-pkg` resolves `paths` as file URLs, so a directory without a
// trailing slash is treated as a file and the lookup starts in its parent,
// reading the parent's `package.json` instead of the directory's own.
function withTrailingSlash(path: string): string {
  if (path.startsWith('file:')) {
    try {
      const fileUrl = new URL(path)
      if (!fileUrl.pathname.endsWith('/')) {
        fileUrl.pathname += '/'
      }
      return fileUrl.href
    } catch {
      return path
    }
  }
  return path.endsWith('/') || path.endsWith('\\') ? path : `${path}/`
}

export class VitestPackageInstaller {
  isPackageExists(name: string, options?: { paths?: string[] } | string): boolean {
    if (typeof options !== 'string') {
      return isPackageExists(
        name,
        options?.paths ? { ...options, paths: options.paths.map(withTrailingSlash) } : options,
      )
    }
    const root = withTrailingSlash(options)
    if (!module.findPackageJSON) {
      return isPackageExists(name, { paths: [root] })
    }
    try {
      const base = root.startsWith('file:') ? new URL(root) : url.pathToFileURL(root)
      return !!module.findPackageJSON(name, base)
    } catch {
      return false
    }
  }

  async ensureInstalled(dependency: string, root: string, version?: string): Promise<boolean> {
    if (process.env.VITEST_SKIP_INSTALL_CHECKS) {
      return true
    }

    if (process.versions.pnp) {
      const targetRequire = createRequire(__dirname)
      try {
        targetRequire.resolve(dependency, { paths: [root, __dirname] })
        return true
      } catch {}
    }

    if (
      /* @__PURE__ */ isPackageExists(dependency, {
        paths: [withTrailingSlash(root), withTrailingSlash(__dirname)],
      })
    ) {
      return true
    }

    process.stderr.write(
      withLabel('red', 'MISSING DEPENDENCY', `Cannot find dependency '${dependency}'\n\n`),
    )

    if (!isTTY) {
      return false
    }

    const prompts = await import('prompts')
    const { install } = await prompts.default({
      type: 'confirm',
      name: 'install',
      message: c.reset(`Do you want to install ${c.green(dependency)}?`),
    })

    if (install) {
      const packageName = version ? `${dependency}@${version}` : dependency
      await (await import('@antfu/install-pkg')).installPackage(packageName, { dev: true })
      // TODO: somehow it fails to load the package after installation, remove this when it's fixed
      process.stderr.write(
        c.yellow(`\nPackage ${packageName} installed, re-run the command to start.\n`),
      )
      process.exit()
      return true
    }

    return false
  }
}
