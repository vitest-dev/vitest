#!/usr/bin/env bash
set -euo pipefail
pnpm install --frozen-lockfile --filter '!docs'
pnpm build
pnpm --filter @vitest/pool-node-instances build:native
pnpm --filter @vitest/pool-node-instances copy-prebuild
pnpm -C test/pool-node-instances test:native
