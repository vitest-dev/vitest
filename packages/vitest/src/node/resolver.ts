import type { ModuleType } from '../types/general'
import type { ResolvedConfig, ServerDepsOptions } from './types/config'
import { existsSync, promises as fsp } from 'node:fs'
import { isBuiltin } from 'node:module'
import { pathToFileURL } from 'node:url'
import { KNOWN_ASSET_RE } from '@vitest/utils/constants'
import { cleanUrl } from '@vitest/utils/helpers'
import { lookupPackageScopeType } from '@vitest/utils/resolver'
import * as esModuleLexer from 'es-module-lexer'
import { dirname, extname, join, resolve } from 'pathe'
import {
  ssrExportAllKey,
  ssrImportKey,
  ssrImportMetaKey,
  ssrModuleExportsKey,
} from 'vite/module-runner'
import { isWindows } from '../utils/env'

export class VitestResolver {
  public readonly options: ExternalizeOptions
  private externalizeConcurrentCache = new Map<string, Promise<string | false | undefined>>()
  public externalizeCache: Map<string, string | false | undefined> = new Map()

  constructor(cacheDir: string, config: ResolvedConfig) {
    // sorting to make cache consistent
    const inline = config.server.deps?.inline
    if (Array.isArray(inline)) {
      inline.sort()
    }
    const external = config.server.deps?.external
    if (Array.isArray(external)) {
      external.sort()
    }
    this.options = {
      moduleDirectories: config.deps.moduleDirectories?.sort(),
      inlineFiles: config.setupFiles.flatMap((file) => {
        if (file.startsWith('file://')) {
          return file
        }
        const resolvedId = resolve(file)
        return [resolvedId, pathToFileURL(resolvedId).href]
      }),
      cacheDir,
      inline,
      external,
    }
  }

  public wasExternalized(file: string): string | false {
    const normalizedFile = normalizeId(file)
    if (!this.externalizeCache.has(normalizedFile)) {
      return false
    }
    return this.externalizeCache.get(normalizedFile) ?? false
  }

  public async shouldExternalize(file: string): Promise<string | false | undefined> {
    const normalizedFile = normalizeId(file)
    if (this.externalizeCache.has(normalizedFile)) {
      return this.externalizeCache.get(normalizedFile)!
    }

    return shouldExternalize(normalizeId(file), this.options, this.externalizeConcurrentCache)
      .then((result) => {
        this.externalizeCache.set(normalizedFile, result)
        return result
      })
      .finally(() => {
        this.externalizeConcurrentCache.delete(normalizedFile)
      })
  }

  public async getExternalizeReason(file: string): Promise<ExternalizeReason> {
    const { reason } = await resolveExternalize(normalizeId(file), this.options)
    return reason
  }
}

function normalizeId(id: string) {
  if (id.startsWith('/@fs/')) {
    id = id.slice(isWindows ? 5 : 4)
  }
  return id
}

export type ExternalizeReason =
  | 'builtin'
  | 'url'
  | 'server.deps.inline'
  | 'setup-file'
  | 'server.deps.external'
  | 'optimized-dependency'
  | 'always-inlined'
  | 'node-module'
  | 'not-node-compatible'
  | 'source'

interface ExternalizeResult {
  externalize: string | false | undefined
  reason: ExternalizeReason
}

interface ExternalizeOptions extends ServerDepsOptions {
  moduleDirectories?: string[]
  inlineFiles?: string[]
  cacheDir?: string
}

const BUILTIN_EXTENSIONS = new Set(['.mjs', '.cjs', '.node', '.wasm'])

const ESM_EXT_RE = /\.(es|esm|esm-browser|esm-bundler|es6|module)\.js$/
const ESM_FOLDER_RE = /\/(es|esm)\/(.*\.js)$/

const defaultInline = [
  /virtual:/,
  /\.[mc]?ts$/,

  // special Vite query strings
  /[?&](init|raw|url|inline)\b/,
  // Vite returns a string for assets imports, even if it's inside "node_modules"
  KNOWN_ASSET_RE,

  /^(?!.*node_modules).*\.mjs$/,
  /^(?!.*node_modules).*\.cjs\.js$/,
  // Vite client
  /vite\w*\/dist\/client\/env.mjs/,
]

const depsExternal = [/\/node_modules\/.*\.cjs\.js$/, /\/node_modules\/.*\.mjs$/]

function guessCJSversion(id: string): string | undefined {
  if (ESM_EXT_RE.test(id)) {
    for (const i of [
      id.replace(ESM_EXT_RE, '.mjs'),
      id.replace(ESM_EXT_RE, '.umd.js'),
      id.replace(ESM_EXT_RE, '.cjs.js'),
      id.replace(ESM_EXT_RE, '.js'),
    ]) {
      if (existsSync(i)) {
        return i
      }
    }
  }
  if (ESM_FOLDER_RE.test(id)) {
    for (const i of [
      id.replace(ESM_FOLDER_RE, '/umd/$1'),
      id.replace(ESM_FOLDER_RE, '/cjs/$1'),
      id.replace(ESM_FOLDER_RE, '/lib/$1'),
      id.replace(ESM_FOLDER_RE, '/$1'),
    ]) {
      if (existsSync(i)) {
        return i
      }
    }
  }
}

// The code from https://github.com/unjs/mlly/blob/c5bcca0cda175921344fd6de1bc0c499e73e5dac/src/syntax.ts#L51-L98
async function isValidNodeImport(id: string) {
  // clean url to strip off `?v=...` query etc.
  // node can natively import files with query params, so externalizing them is safe.
  id = cleanUrl(id)

  const extension = extname(id)

  if (BUILTIN_EXTENSIONS.has(extension)) {
    return true
  }

  if (extension !== '.js') {
    return false
  }

  id = id.replace('file:///', '')

  if (lookupPackageScopeType(dirname(id)) === 'esm') {
    return true
  }

  if (/\.(?:\w+-)?esm?(?:-\w+)?\.js$|\/esm?\//.test(id)) {
    return false
  }

  try {
    await esModuleLexer.init()
    const code = await fsp.readFile(id, 'utf8')
    const [, , , hasModuleSyntax] = esModuleLexer.parse(code)
    return !hasModuleSyntax
  } catch {
    return false
  }
}

const ESM_SYNTAX_MARKERS = [
  ssrImportKey,
  ssrModuleExportsKey,
  ssrExportAllKey,
  ssrImportMetaKey,
  // TODO: use ssrExportNameKey when Vite 6 support is over
  '__vite_ssr_exportName__',
]

const CJS_GLOBALS_REFERENCE_RE = /\b(?:module|exports|require|__filename|__dirname)\b/

// mirrors the Node.js module detection algorithm: the file extension wins,
// then the `type` field in the package scope, then the presence of
// ESM syntax. the ssr transform always rewrites static imports/exports and
// `import.meta` into `__vite_ssr_` helpers, so the transformed code is
// checked first: it reflects the compiled output (type-only imports are
// already erased), and a module without the markers cannot be an ES module.
// a marker hit is then confirmed against the lexed source because the
// transform preserves comments and strings that can mention the markers.
// dynamic imports never count because they are allowed in CommonJS modules
export async function detectModuleType(
  file: string | null,
  code: string,
  loadSource?: () => Promise<string | null>,
): Promise<ModuleType> {
  if (file) {
    const filepath = cleanUrl(file)
    const extension = extname(filepath)
    if (extension === '.cjs' || extension === '.cts') {
      return 'cjs'
    }
    if (extension === '.mjs' || extension === '.mts') {
      return 'esm'
    }
    const scopeType = lookupPackageScopeType(dirname(filepath))
    if (scopeType !== 'none') {
      return scopeType
    }
  }
  if (!ESM_SYNTAX_MARKERS.some((marker) => code.includes(marker))) {
    return 'cjs'
  }
  // a false "esm" verdict can only break modules that reference the CommonJS
  // variables, so the source is read and lexed only when both signals appear
  if (!CJS_GLOBALS_REFERENCE_RE.test(code)) {
    return 'esm'
  }
  const source = loadSource ? await loadSource() : null
  if (source != null) {
    try {
      await esModuleLexer.init()
      const [, , , hasModuleSyntax] = esModuleLexer.parse(source)
      if (!hasModuleSyntax) {
        return 'cjs'
      }
    } catch {
      // the lexer cannot parse TypeScript types or non-JS sources,
      // trust the markers
    }
  }
  return 'esm'
}

async function shouldExternalize(
  id: string,
  options: ExternalizeOptions,
  cache: Map<string, Promise<string | false | undefined>>,
): Promise<string | false | undefined> {
  if (!cache.has(id)) {
    cache.set(
      id,
      resolveExternalize(id, options).then((result) => result.externalize),
    )
  }
  return cache.get(id)!
}

async function resolveExternalize(
  id: string,
  options?: ExternalizeOptions,
): Promise<ExternalizeResult> {
  if (isBuiltin(id)) {
    return { externalize: id, reason: 'builtin' }
  }

  // data: should be processed by native import,
  // since it is a feature of ESM.
  // also externalize network imports since nodejs allows it when --experimental-network-imports
  if (id.startsWith('data:') || /^(?:https?:)?\/\//.test(id)) {
    return { externalize: id, reason: 'url' }
  }

  const moduleDirectories = options?.moduleDirectories || ['/node_modules/']

  if (matchPattern(id, moduleDirectories, options?.inline)) {
    return { externalize: false, reason: 'server.deps.inline' }
  }
  if (options?.inlineFiles && options?.inlineFiles.includes(id)) {
    return { externalize: false, reason: 'setup-file' }
  }
  if (matchPattern(id, moduleDirectories, options?.external)) {
    return { externalize: id, reason: 'server.deps.external' }
  }

  // Unless the user explicitly opted to inline them, externalize Vite deps.
  // They are too big to inline by default.
  if (options?.cacheDir && id.includes(options.cacheDir)) {
    return { externalize: id, reason: 'optimized-dependency' }
  }

  const isLibraryModule = moduleDirectories.some((dir) => id.includes(dir))
  const guessCJS = isLibraryModule && options?.fallbackCJS
  id = guessCJS ? guessCJSversion(id) || id : id

  if (matchPattern(id, moduleDirectories, defaultInline)) {
    return { externalize: false, reason: 'always-inlined' }
  }
  if (matchPattern(id, moduleDirectories, depsExternal)) {
    return { externalize: id, reason: 'node-module' }
  }

  if (isLibraryModule && (await isValidNodeImport(id))) {
    return { externalize: id, reason: 'node-module' }
  }
  return { externalize: undefined, reason: isLibraryModule ? 'not-node-compatible' : 'source' }
}

function matchPattern(
  id: string,
  moduleDirectories: string[],
  patterns?: (string | RegExp)[] | true,
) {
  if (patterns == null) {
    return false
  }
  if (patterns === true) {
    return true
  }
  for (const ex of patterns) {
    if (typeof ex === 'string') {
      if (moduleDirectories.some((dir) => id.includes(join(dir, ex)))) {
        return true
      }
    } else {
      if (ex.test(id)) {
        return true
      }
    }
  }
  return false
}
