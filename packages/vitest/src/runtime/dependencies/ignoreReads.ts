let ignoring = false

export function isIgnoringReads(): boolean {
  return ignoring
}

/**
 * Ignores the files that are read to load a module, the imports are recorded separately.
 */
export function ignoreReads<T>(load: () => T): T {
  const previous = ignoring
  ignoring = true
  try {
    return load()
  } finally {
    ignoring = previous
  }
}
