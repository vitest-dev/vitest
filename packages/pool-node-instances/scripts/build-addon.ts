// Builds the native addon: `pnpm build:native`, or `pnpm build:native -- --arch=x64`.
// The scripts in package.json do not name node-gyp. If a script of a published
// package names node-gyp, Yarn 4 adds node-gyp@latest as a dependency of the
// package in every project that installs it from the npm registry.
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'

const require = createRequire(import.meta.url)
const nodeGyp = require.resolve('node-gyp/bin/node-gyp.js')
const args = process.argv.slice(2)

async function main(): Promise<void> {
  // Retry header downloads (`node-gyp install`) when nodejs.org has a transient
  // connection timeout on CI, without retrying actual C++ compilation failures.
  for (let attempt = 1; ; attempt++) {
    try {
      execFileSync(process.execPath, [nodeGyp, 'install', ...args], { stdio: 'inherit' })
      break
    } catch (error) {
      if (attempt >= 4) {
        throw error
      }
      await delay(attempt * 2000)
    }
  }

  execFileSync(process.execPath, [nodeGyp, 'rebuild', ...args], { stdio: 'inherit' })
}

void main().catch((error) => {
  console.error(error)
  process.exit(1)
})
