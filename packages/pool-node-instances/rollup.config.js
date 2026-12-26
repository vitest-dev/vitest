import { defineConfig } from 'rollup'
import oxc from 'unplugin-oxc/rollup'
import { createDtsUtils } from '../../scripts/build-utils.js'

const dts = createDtsUtils()
const external = [/^node:/, /^vitest(\/|$)/]
const entries = { index: 'src/index.ts' }
const transform = () => oxc({ transform: { target: 'node22' } })

export default defineConfig([
  {
    input: { ...entries, 'import-flags': 'src/import-flags.ts' },
    output: {
      dir: 'dist',
      format: 'esm',
    },
    external,
    plugins: [...dts.isolatedDecl({ include: '**/src/index.ts' }), transform()],
  },
  {
    input: {
      host: 'src/host.cts',
      entry: 'src/entry.cts',
      'snapshot-entry': 'src/snapshot-entry.cts',
    },
    output: {
      dir: 'dist',
      format: 'cjs',
      entryFileNames: '[name].cjs',
      chunkFileNames: '[name]-[hash].cjs',
    },
    external,
    plugins: [transform()],
  },
  {
    input: dts.dtsInput(entries),
    output: { dir: 'dist', format: 'esm', entryFileNames: '[name].d.ts' },
    external,
    watch: false,
    plugins: dts.dts(),
  },
])
