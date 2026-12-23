export default function FunctionReporter(options) {
  this.options = options
}

Object.defineProperty(FunctionReporter, 'name', {
  value: 'function-reporter',
})

FunctionReporter.prototype.onInit = function (ctx) {
  this.ctx = ctx
}

FunctionReporter.prototype.onTestRunEnd = function () {
  this.ctx.logger.log(`function reporter options ${JSON.stringify(this.options)}`)
}
