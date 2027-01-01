import type { Plugin } from 'vite'
import { automockPlugin, hoistMocksPlugin } from '@vitest/mocker/node'
import { normalize } from 'pathe'
import { distDir } from '../../paths'
import { usesModuleLoader } from '../moduleLoader/environment'
import { generateCodeFrame } from '../printError'

export interface MocksPluginOptions {
  filter?: (id: string) => boolean
}

export function MocksPlugins(options: MocksPluginOptions = {}): Plugin[] {
  const normalizedDistDir = normalize(distDir)
  const hoistMocks = hoistMocksPlugin({
    filter(id) {
      if (id.includes(normalizedDistDir)) {
        return false
      }
      if (options.filter) {
        return options.filter(id)
      }
      return true
    },
    codeFrameGenerator(node, id, code) {
      return generateCodeFrame(code, 4, node.start + 1)
    },
  })
  // `moduleLoaderTransform` hoists the mocks itself and keeps the imports static
  hoistMocks.applyToEnvironment = (environment) => !usesModuleLoader(environment)
  return [hoistMocks, automockPlugin()]
}
