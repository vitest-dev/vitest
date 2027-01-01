import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const TIMEOUT = 5_000

export function parseMetadata(code) {
  const yaml = code.match(/\/\*---([\s\S]*?)---\*\//)?.[1] ?? ''
  const list = (key) => {
    const inline = yaml.match(new RegExp(`^${key}:\\s*\\[([^\\]]*)\\]`, 'm'))
    if (inline) {
      return inline[1].split(',').map((value) => value.trim()).filter(Boolean)
    }
    const block = yaml.match(new RegExp(`^${key}:[ \\t]*\\n((?:[ \\t]+- .*\\n?)+)`, 'm'))
    return block ? Array.from(block[1].matchAll(/- (\S+)/g), (match) => match[1]) : []
  }
  const negative = yaml.match(/^negative:\s*\n\s+phase: (\w+)\s*\n\s+type: (\w+)/m)
  return {
    flags: list('flags'),
    features: list('features'),
    includes: list('includes'),
    negative: negative ? { phase: negative[1], type: negative[2] } : undefined,
  }
}

// `load` imports the file, `root` is the directory with `harness` and `language`
export async function runCase(root, file, load) {
  const { flags, includes, negative } = parseMetadata(
    readFileSync(join(root, 'language', file), 'utf8'),
  )
  // the harness files are scripts, they define global functions
  for (const name of new Set(['assert.js', 'sta.js', ...includes])) {
    ;(0, eval)(readFileSync(join(root, 'harness', name), 'utf8'))
  }

  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('The test did not finish.')), TIMEOUT)
  })
  const done = new Promise((resolve, reject) => {
    globalThis.$DONE = (error) => (error ? reject(error) : resolve())
  })
  done.catch(() => {})

  let failure
  try {
    const loading = load()
    await Promise.race([flags.includes('async') ? loading.then(() => done) : loading, timeout])
  } catch (error) {
    failure = { error }
  } finally {
    clearTimeout(timer)
  }

  if (!negative) {
    if (failure) {
      throw toError(failure.error)
    }
    return
  }
  if (!failure) {
    throw new Error(`Expected a ${negative.type}, but the module loaded.`)
  }
  if (getName(failure.error) !== negative.type) {
    throw new Error(`Expected a ${negative.type}, got ${toError(failure.error).message}`)
  }
}

// some tests change the global objects that Vitest needs to report an error
function toError(error) {
  const name = getName(error)
  return new Error(name ? `${name}: ${error.message}` : String(error))
}

// an error of the server is a plain object in the worker
function getName(error) {
  const name = error?.constructor?.name
  return name === 'Object' ? error.name : name
}
