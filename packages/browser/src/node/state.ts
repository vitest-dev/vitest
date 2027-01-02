import type { BrowserServerState as IBrowserServerState, TestProject } from 'vitest/node'
import type { WebSocketBrowserRPC } from '../types'

export class BrowserServerState implements IBrowserServerState {
  public readonly orchestrators: Map<string, WebSocketBrowserRPC> = new Map()
  public readonly testers: Map<string, WebSocketBrowserRPC> = new Map()
  // reported by the orchestrator: whether the browser accepts an import map after a module loaded
  public lateImportMaps: boolean | undefined

  // a rule stays in the document until the run ends, and a non-isolated
  // run shares one document between its files
  public usesImportMaps(config: TestProject['config']): boolean {
    const option = config.browser.importMapMocks
    if (option === true) {
      return true
    }
    return option !== false && this.lateImportMaps === true && config.isolate
  }

  // a module served at its original url can be replaced by a mock in another test file
  public needsRevalidation(config: TestProject['config']): boolean {
    // playwright ignores the HTTP cache while a mock is intercepted
    if (config.browser.provider?.name === 'playwright') {
      return false
    }
    const canUseImportMaps = config.browser.importMapMocks !== false && config.isolate
    // the instance has not started, so it has not loaded any test modules yet
    if (canUseImportMaps && this.lateImportMaps === undefined) {
      return false
    }
    return !this.usesImportMaps(config)
  }
}
