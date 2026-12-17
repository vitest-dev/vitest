#!/usr/bin/env bash
# Run after pnpm build and copy-prebuild. Test the release candidates together:
# the matching version of Vitest might not exist on npm yet.
set -euo pipefail
cd "$(dirname "$0")/../.."
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
pnpm --filter vitest --filter @vitest/mocker --filter @vitest/spy \
  --filter @vitest/pool-node-instances pack --pack-destination "$root" >/dev/null
version=$(node -p "require('./packages/vitest/package.json').version")
vite=$(node -p "require('vite/package.json').version")
pool="$root/vitest-pool-node-instances-$version.tgz"
tar -xzf "$pool" -C "$root" package/prebuilds
diff -r packages/pool-node-instances/prebuilds "$root/package/prebuilds"

# Yarn can add node-gyp when a published script mentions it.
tar -xOzf "$pool" package/package.json | node -e '
  const pkg = JSON.parse(require("node:fs").readFileSync(0))
  require("node:assert/strict").equal(pkg.peerDependencies.vitest, process.argv[1])
  for (const script of Object.values(pkg.scripts)) {
    require("node:assert/strict").doesNotMatch(script, /\b(node-gyp|prebuild-install)\b/)
  }
' "$version"

check() {
  local manager=$1
  mkdir "$root/$manager"
  cd "$root/$manager"
  cat > package.json <<JSON
{
  "name": "pool-install-check",
  "private": true,
  "dependencies": {
    "@vitest/pool-node-instances": "file:../vitest-pool-node-instances-$version.tgz",
    "vitest": "file:../vitest-$version.tgz",
    "@vitest/mocker": "file:../vitest-mocker-$version.tgz",
    "@vitest/spy": "file:../vitest-spy-$version.tgz",
    "vite": "$vite"
  },
  "resolutions": {
    "@vitest/mocker": "file:../vitest-mocker-$version.tgz",
    "@vitest/spy": "file:../vitest-spy-$version.tgz"
  }
}
JSON
  case "$manager" in
    npm) npm install --no-audit --no-fund ;;
    yarn)
      printf 'nodeLinker: node-modules\nenableScripts: true\nenableGlobalCache: false\n' > .yarnrc.yml
      touch yarn.lock
      # The temporary consumer has no lockfile yet, even on CI.
      npx -y corepack@0.34.0 yarn@4.18.1 install --no-immutable
      ;;
    pnpm)
      cat > pnpm-workspace.yaml <<YAML
overrides:
  '@vitest/mocker': file:../vitest-mocker-$version.tgz
  '@vitest/spy': file:../vitest-spy-$version.tgz
YAML
      pnpm install --no-frozen-lockfile
      ;;
  esac
  local pkg=node_modules/@vitest/pool-node-instances
  test ! -e "$pkg/binding.gyp" && test ! -e "$pkg/build" || {
    echo "$manager: the installed pool contains native build files" >&2
    exit 1
  }
  cat > vitest.config.mjs <<'JS'
import { nodeInstances } from '@vitest/pool-node-instances'
export default { test: { pool: nodeInstances({ fallback: 'error' }), maxWorkers: 1 } }
JS
  for i in 1 2 3; do
    cat > "file$i.test.mjs" <<'JS'
import { appendFileSync } from 'node:fs'
import { expect, test } from 'vitest'
test('isolates the file', () => {
  expect(globalThis.marker).toBeUndefined()
  globalThis.marker = true
  appendFileSync('pids', `${process.pid}\n`)
})
JS
  done
  node node_modules/vitest/vitest.mjs run --reporter=default
  test "$(wc -l < pids)" -eq 3
  test "$(sort -u pids | wc -l)" -eq 1
  echo "$manager installed and ran the prebuilt addon"
}

for manager in npm yarn pnpm; do
  (check "$manager")
done
