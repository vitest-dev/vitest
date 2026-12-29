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

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}
