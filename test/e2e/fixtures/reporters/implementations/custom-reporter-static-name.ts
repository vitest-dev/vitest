import type { Reporter, Vitest } from 'vitest/node'

export default class CustomNamedReporter implements Reporter {
  static name = 'my-custom-reporter'
  options?: unknown
  ctx!: Vitest

  constructor(options?: unknown) {
    this.options = options
  }

  onInit(ctx: Vitest) {
    this.ctx = ctx
  }

  onTestRunEnd() {
    this.ctx.logger.log('hello from named custom reporter')
    this.ctx.logger.log(`named custom reporter options ${JSON.stringify(this.options)}`)
  }
}
