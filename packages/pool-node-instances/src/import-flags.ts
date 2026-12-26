// Node.js loads the --import modules only before a main entry point, and the
// embedder's main script of an Environment is not one. Load them like
// Node.js does: in order, resolved from the current working directory.
import { pathToFileURL } from 'node:url'

export async function importFlagModules(specifiers: readonly string[]): Promise<void> {
  const parentURL = pathToFileURL(`${process.cwd()}/`).href
  for (let i = 0; i < specifiers.length; i++) {
    await import(import.meta.resolve(specifiers[i]!, parentURL))
  }
}
