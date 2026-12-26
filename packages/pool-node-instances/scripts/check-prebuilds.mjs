import assert from 'node:assert/strict'
import { readdirSync, statSync } from 'node:fs'

// The publish job runs on Node.js 24, but the addon targets Node.js 26.
const abi = 147
const targets = [
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64-glibc',
  'linux-arm64-musl',
  'linux-x64-glibc',
  'linux-x64-musl',
  'win32-x64',
]
const root = new URL('../prebuilds/', import.meta.url)
assert.deepEqual(readdirSync(root).sort(), targets, 'Expected one prebuild per target')
for (const target of targets) {
  const dir = new URL(`${target}/`, root)
  const file = `node.abi${abi}.node`
  assert.deepEqual(readdirSync(dir), [file], `Expected ${target}/${file}`)
  const stat = statSync(new URL(file, dir))
  assert(stat.isFile() && stat.size > 0, `Invalid ${target}/${file}`)
}
