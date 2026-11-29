import type { Plugin } from 'vite'
import { automockPlugin, hoistMocksPlugin } from '@vitest/mocker/node'
import { normalize } from 'pathe'
import { distDir } from '../../paths'
import { generateCodeFrame } from '../printError'
import { isLinkedEnvironment } from './runnerTransform'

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
  const transform = hoistMocks.transform
  if (typeof transform === 'function') {
    // the linker transform hoists the mocks of linked environments and keeps their imports static
    hoistMocks.transform = function (code, id, transformOptions) {
      const environment = this.environment
      if (
        isLinkedEnvironment(
          environment.name,
          environment.config.test?.experimental?.lazyImports,
          !!environment.config.test?.browser?.enabled,
        )
      ) {
        return
      }
      return transform.call(this, code, id, transformOptions)
    }
  }
  return [hoistMocks, automockPlugin()]
}
