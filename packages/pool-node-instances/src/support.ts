// Decides whether this Node.js can run the pool.
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)

// Node.js v26.11.0 is the first release in which several Environments can
// share one isolate (nodejs/node#65977, nodejs/node#66239).
const MINIMUM = [26, 11, 0]

export function detect(): { addon: string } | { reason: string } {
  if (!isAtLeast(process.versions.node, MINIMUM)) {
    return {
      reason: `Node.js v${MINIMUM.join('.')} or later is required (current: ${process.version})`,
    }
  }
  try {
    const addon = findAddon()
    if (!addon) {
      return {
        reason: `no native addon for ${platformTag()} and Node.js ABI ${process.versions.modules}`,
      }
    }
    require(addon)
    return { addon }
  } catch (error) {
    return {
      reason: `the native addon failed to load: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

const libcKey = Symbol.for('@vitest/pool-node-instances.libc')

/**
 * The directory of the prebuilt addon, for example linux-x64-glibc or
 * darwin-arm64. On Linux, an addon built against glibc does not load with
 * musl (Alpine), and the other way around.
 */
export function platformTag(): string {
  if (process.platform !== 'linux') {
    return `${process.platform}-${process.arch}`
  }
  const cache = globalThis as Record<symbol, string | undefined>
  let libc = cache[libcKey]
  if (libc === undefined) {
    const report = process.report?.getReport()
    const header =
      typeof report === 'object' && report !== null && 'header' in report
        ? report.header
        : undefined
    const glibc =
      typeof header === 'object' &&
      header !== null &&
      'glibcVersionRuntime' in header &&
      typeof header.glibcVersionRuntime === 'string'
        ? header.glibcVersionRuntime
        : undefined
    libc = glibc ? 'glibc' : 'musl'
    cache[libcKey] = libc
  }
  return `linux-${process.arch}-${libc}`
}

/**
 * Whether the version (for example '26.13.0' or '26.11.0-rc.1') is the minimum
 * or later. Ignores pre-release and build suffixes so that pre-releases of the
 * minimum version are accepted.
 */
export function isAtLeast(version: string, minimum: number[]): boolean {
  const parts = version
    .split(/[-+]/)[0]!
    .split('.')
    .map((part) => (part === '' ? Number.NaN : Number(part)))
  for (let i = 0; i < minimum.length; i++) {
    const part = parts[i] ?? 0
    if (part !== minimum[i]) {
      return part > minimum[i]!
    }
  }
  return true
}

function findAddon(): string | undefined {
  const candidates = [
    '../build/Release/node_instances.node',
    `../prebuilds/${platformTag()}/node.abi${process.versions.modules}.node`,
  ]
  for (const candidate of candidates) {
    const path = fileURLToPath(new URL(candidate, import.meta.url))
    if (existsSync(path)) {
      return path
    }
  }
  return undefined
}
