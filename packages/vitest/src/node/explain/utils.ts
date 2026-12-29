import { cleanUrl } from '@vitest/utils/helpers'
import { getRootRelativePath } from '../cache/results'

const PACKAGE_RE = /^(.*\/node_modules\/((?:@[^/]+\/)?[^/]+))(?:\/|$)/

/** Mocks apply to a module with any query, and to a builtin with or without the `node:` prefix. */
export function getMockKey(id: string): string {
  return cleanUrl(id).replace(/^node:/, '')
}

export function getPackage(id: string): { name: string; directory: string } | undefined {
  const match = cleanUrl(id).match(PACKAGE_RE)
  return match ? { name: match[2], directory: match[1] } : undefined
}

export function getDisplayPath(root: string, id: string): string {
  const index = id.lastIndexOf('/node_modules/')
  return index === -1 ? getRootRelativePath(root, id) : id.slice(index + 1)
}

/** Sums the time of the modules, `undefined` if none of them was measured. */
export function sumTime(
  ids: Iterable<string>,
  getTime: ((id: string) => number | undefined) | undefined,
): number | undefined {
  let total: number | undefined
  for (const id of ids) {
    const time = getTime?.(id)
    if (time != null) {
      total = (total ?? 0) + time
    }
  }
  return total
}

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

export function findMockCall(
  source: string,
  specifier: string,
): { call: string; line?: number; isImport: boolean } {
  const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = source.match(
    new RegExp(`\\bmock(?:<[^\\n]*>)?\\(\\s*(import\\(\\s*)?(['"\`])${escaped}\\2`),
  )
  const isImport = !!match?.[1]
  return {
    call: isImport ? `vi.mock(import('${specifier}'))` : `vi.mock('${specifier}')`,
    line: match ? source.slice(0, match.index).split('\n').length : undefined,
    isImport,
  }
}
