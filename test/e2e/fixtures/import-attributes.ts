import { viteVersion } from 'vitest/node'

const [major, minor] = viteVersion.split('.').map(Number)

export const supportsImportAttributes = major > 8 || (major === 8 && minor >= 5)

// the types of older versions do not have the option
export const importAttributes = { importAttributes: true }
