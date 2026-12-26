import type { TestError } from 'vitest'
import { parseStacktrace } from '@vitest/utils/source-map'
import { useLocalStorage } from '@vueuse/core'
import Filter from 'ansi-to-html'

export const preferredDiffMode = useLocalStorage('vitest-ui_diff-mode', 'unified')

export function isTestFile(name: string, fileName?: string) {
  return fileName && name.endsWith(fileName)
}

export async function openInEditor(name: string, line: number, column: number) {
  const url = encodeURI(`${name}:${line}:${column}`)
  await fetch(`/__open-in-editor?file=${url}`)
}

export function createAnsiToHtmlFilter(dark: boolean) {
  return new Filter({
    fg: dark ? '#FFF' : '#000',
    bg: dark ? '#000' : '#FFF',
    colors: {
      1: 'var(--fail)',
      2: 'var(--pass)',
      3: 'var(--warn)',
      4: 'var(--blue)',
      5: 'var(--magenta)',
      6: 'var(--cyan)',
    },
  })
}

function isPrimitive(value: unknown) {
  return value === null || (typeof value !== 'function' && typeof value !== 'object')
}

export function parseError(e: unknown) {
  let error = e as TestError

  if (isPrimitive(e)) {
    error = {
      message: String(error).split(/\n/g)[0],
      stack: String(error),
      name: '',
      stacks: [],
    }
  }

  if (!e) {
    const err = new Error('unknown error')
    error = {
      message: err.message,
      stack: err.stack,
      name: '',
      stacks: [],
    }
  }

  error.stacks = parseStacktrace(error.stack || '', {
    ignoreStackEntries: [],
  })

  return error
}
