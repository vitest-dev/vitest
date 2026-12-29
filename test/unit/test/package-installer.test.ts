import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, onTestFinished } from 'vitest'
import { VitestPackageInstaller } from '../../../packages/vitest/src/node/packageInstaller'

const dependency = 'vitest-package-installer-fake-dep'

// The project root has its own `package.json` and the dependency installed,
// while the parent `package.json` cannot be read (invalid JSON stands in for
// an unreadable ancestor, which `chmod` cannot simulate as root or on
// Windows). Resolving from the parent instead of the root itself therefore
// fails, even though the dependency is installed.
function scaffoldProject(): string {
  const parent = mkdtempSync(join(tmpdir(), 'vitest-package-installer-'))
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }))

  const root = join(parent, 'project')
  const dependencyDir = join(root, 'node_modules', dependency)
  mkdirSync(dependencyDir, { recursive: true })
  writeFileSync(join(parent, 'package.json'), '{ invalid json')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'project', type: 'module' }))
  writeFileSync(
    join(dependencyDir, 'package.json'),
    JSON.stringify({
      name: dependency,
      version: '1.0.0',
      type: 'module',
      exports: './index.js',
    }),
  )
  writeFileSync(join(dependencyDir, 'index.js'), 'export default 1\n')
  return root
}

describe('VitestPackageInstaller', () => {
  it('ensureInstalled resolves from a root without a trailing slash', async () => {
    const root = scaffoldProject()
    const installer = new VitestPackageInstaller()

    await expect(installer.ensureInstalled(dependency, root)).resolves.toBe(true)
  })

  it('isPackageExists resolves from a root without a trailing slash', () => {
    const root = scaffoldProject()
    const installer = new VitestPackageInstaller()

    expect(installer.isPackageExists(dependency, root)).toBe(true)
    expect(installer.isPackageExists(dependency, { paths: [root] })).toBe(true)
  })

  it('isPackageExists accepts a root with a trailing slash or as a file URL', () => {
    const root = scaffoldProject()
    const installer = new VitestPackageInstaller()

    expect(installer.isPackageExists(dependency, `${root}/`)).toBe(true)
    expect(installer.isPackageExists(dependency, pathToFileURL(root).href)).toBe(true)
    expect(installer.isPackageExists(dependency, { paths: [pathToFileURL(root).href] })).toBe(true)
  })

  it('isPackageExists still reports a missing dependency', () => {
    const root = scaffoldProject()
    const installer = new VitestPackageInstaller()

    expect(installer.isPackageExists('vitest-package-installer-missing-dep', root)).toBe(false)
    expect(
      installer.isPackageExists('vitest-package-installer-missing-dep', { paths: [root] }),
    ).toBe(false)
  })
})
