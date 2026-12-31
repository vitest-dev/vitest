import type { Plugin } from 'vite'
import { hash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire, isBuiltin } from 'node:module'
import { pathToFileURL } from 'node:url'
import { nanoid } from '@vitest/utils/helpers'
import { dirname, isAbsolute, join, normalize } from 'pathe'
import * as vite from 'vite'
import { distDir } from '../../paths'
import { createDebugger } from '../../utils/debugger'

const debug = createDebugger('vitest:prebundle')

const ENTRY = 'virtual:vitest-environment'
// changes when the content of the bundle changes
const BUNDLE_VERSION = 1

// jsdom works without these packages, it finds them with `require` in `try/catch`
const OPTIONAL_PACKAGES = ['canvas', '@napi-rs/canvas', 'bufferutil', 'utf-8-validate']

// see `createBlobImplGetter`
const INTERNAL_FILES = [
  'lib/generated/idl/webidl2js-api.js',
  'lib/generated/idl/utils.js',
  'lib/jsdom/living/generated/utils.js',
]

const bundles = new Map<string, Promise<string | undefined>>()

/**
 * Returns the path of the file with `jsdom` and its dependencies, `undefined` if it cannot be bundled.
 */
export function prebundleJsdom(cacheDir: string): Promise<string | undefined> {
  let bundle = bundles.get(cacheDir)
  if (!bundle) {
    bundle = createJsdomBundle(cacheDir).catch((error) => {
      debug?.('cannot bundle jsdom', error)
      return undefined
    })
    bundles.set(cacheDir, bundle)
  }
  return bundle
}

async function createJsdomBundle(cacheDir: string): Promise<string | undefined> {
  // the workers import `jsdom` from the same directory
  const entry = createRequire(join(distDir, 'index.js')).resolve('jsdom')
  const root = findPackage(entry)
  if (!root) {
    return undefined
  }
  const directory = join(cacheDir, 'vitest-environments')
  const name = `jsdom-${hash('sha1', `${BUNDLE_VERSION}\0${entry}`, 'hex').slice(0, 12)}`
  const file = join(directory, `${name}.mjs`)
  const manifestFile = join(directory, `${name}.json`)
  if (existsSync(file) && (await isUpToDate(manifestFile))) {
    return file
  }

  const start = performance.now()
  const internal = INTERNAL_FILES.map((path) => join(root, path)).find((path) => existsSync(path))
  const code = `import jsdom from ${JSON.stringify(entry)}\n${
    internal
      ? `import internals from ${JSON.stringify(internal)}\nexport { internals }\n`
      : `export const internals = {}\n`
  }export default jsdom\n`
  const packages: Record<string, string> = {}
  const result = await vite.build({
    configFile: false,
    envDir: false,
    root,
    logLevel: 'silent',
    publicDir: false,
    plugins: [createEnvironmentPlugin(code, packages)],
    ssr: { noExternal: true, target: 'node' },
    build: {
      ssr: true,
      write: false,
      minify: false,
      target: 'esnext',
      sourcemap: false,
      rollupOptions: {
        input: { jsdom: ENTRY },
        output: {
          format: 'es',
          ...('rolldownVersion' in vite
            ? { codeSplitting: false }
            : { inlineDynamicImports: true }),
        },
      },
    },
  })
  const output = Array.isArray(result) ? result[0] : result
  if (!('output' in output) || output.output.length !== 1) {
    return undefined
  }
  const external = findExternalRequire(output.output[0].code)
  if (external) {
    debug?.(`cannot bundle jsdom, the bundle has ${external}`)
    return undefined
  }
  await mkdir(directory, { recursive: true })
  // several Vitest processes can write the same file
  const temporary = join(directory, `${name}-${nanoid()}`)
  try {
    await writeFile(temporary, output.output[0].code)
    await rm(manifestFile, { force: true })
    await rename(temporary, file)
    await writeFile(manifestFile, JSON.stringify(packages))
  } finally {
    await rm(temporary, { force: true })
  }
  debug?.(`bundled jsdom in ${Math.round(performance.now() - start)}ms`, file)
  return file
}

// the version of each package in the bundle did not change
async function isUpToDate(manifestFile: string): Promise<boolean> {
  try {
    const packages: Record<string, string> = JSON.parse(await readFile(manifestFile, 'utf-8'))
    const paths = Object.keys(packages)
    return paths.length > 0 && paths.every((path) => getVersion(path) === packages[path])
  } catch {
    return false
  }
}

function getVersion(root: string): string {
  return String(JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8')).version)
}

function findPackage(file: string): string | undefined {
  let directory = dirname(normalize(file))
  while (directory.includes('/node_modules/')) {
    try {
      const { name, version } = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf-8'))
      if (name && version) {
        return directory
      }
    } catch {}
    directory = dirname(directory)
  }
}

// `require` of a file that the bundle does not have fails when jsdom calls it
function findExternalRequire(code: string): string | undefined {
  for (const [call, argument] of code.matchAll(/\b__require\(([^)]*)\)/g)) {
    const specifier = /^(['"])([^'"]+)\1$/.exec(argument)?.[2]
    if (!specifier || !isBuiltin(specifier)) {
      return call
    }
  }
}

// a template in `require` becomes a list of the files that it can load
function expandRequire(code: string, id: string): string {
  return code.replace(
    /\brequire\(`(\.[^`$]*\/)\$\{([^{}`]+)\}([^`$/]*)`\)/g,
    (call, prefix: string, name: string, suffix: string) => {
      const directory = join(dirname(id), prefix)
      if (!existsSync(directory)) {
        return call
      }
      const files = readdirSync(directory).filter((file) => file.endsWith(suffix))
      const loaders = files.map(
        (file) =>
          `${JSON.stringify(file.slice(0, file.length - suffix.length))}: () => require(${JSON.stringify(prefix + file)})`,
      )
      return `({ ${loaders.join(', ')} })[${name}]()`
    },
  )
}

// the code runs from another directory, so the paths of its files are fixed
function createEnvironmentPlugin(entry: string, packages: Record<string, string>): Plugin {
  return {
    name: 'vitest:prebundle-environment',
    enforce: 'pre',
    resolveId(id) {
      if (id === ENTRY) {
        return `\0${ENTRY}`
      }
    },
    load(id) {
      if (id === `\0${ENTRY}`) {
        return entry
      }
    },
    transform(code, id) {
      if (!isAbsolute(id)) {
        return
      }
      const root = findPackage(id)
      if (root) {
        packages[root] ??= getVersion(root)
      }
      const require = createRequire(id)
      const resolve = (specifier: string): string | undefined => {
        try {
          return require.resolve(specifier)
        } catch {
          return undefined
        }
      }
      const missing = (specifier: string) =>
        `(() => { throw Object.assign(new Error(${JSON.stringify(`Cannot find module '${specifier}'`)}), { code: 'MODULE_NOT_FOUND' }) })()`
      const result = expandRequire(code, id)
        .replace(/\brequire\.resolve\((['"])([^'"]+)\1\)/g, (_, __, specifier) => {
          const path = resolve(specifier)
          return path ? JSON.stringify(path) : missing(specifier)
        })
        .replace(/\brequire\((['"])([^'"]+)\1\)/g, (call, _, specifier) => {
          if (!OPTIONAL_PACKAGES.includes(specifier)) {
            return call
          }
          const path = resolve(specifier)
          return path
            ? `process.getBuiltinModule('node:module').createRequire(${JSON.stringify(id)})(${JSON.stringify(path)})`
            : missing(specifier)
        })
        .replace(/\bimport\.meta\.url\b/g, JSON.stringify(pathToFileURL(id).href))
        .replace(/(?<![.\w$])__dirname\b/g, JSON.stringify(dirname(id)))
        .replace(/(?<![.\w$])__filename\b/g, JSON.stringify(id))
      return result === code ? undefined : { code: result, map: null }
    },
  }
}
