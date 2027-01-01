import type {
  EvaluatedModuleNode,
  EvaluatedModules,
  FetchFunction,
  ModuleRunnerTransport,
} from 'vite/module-runner'
import type { ResolveFunctionResult } from '../../types/general'
import { withInlineSourceMap } from '../../utils/moduleSourceMap'
import { EnvironmentTeardownError } from '../utils'

export interface VitestTransportOptions {
  fetchModule: FetchFunction
  resolveId: (id: string, importer?: string) => Promise<ResolveFunctionResult | null>
  // the result of an earlier `resolveId` call with the same arguments
  getResolvedId?: (id: string, importer?: string) => ResolveFunctionResult | null | undefined
  /**
   * Add the source map comment to the fetched code, debuggers read it from the compiled script.
   * Stack traces don't need it, they read the source map from the module.
   */
  inlineSourceMap?: boolean
}

export class VitestTransport implements ModuleRunnerTransport {
  constructor(
    private options: VitestTransportOptions,
    private evaluatedModules: EvaluatedModules,
    private callstacks: WeakMap<EvaluatedModuleNode, string[]>,
  ) {}

  async resolveId(id: string, importer?: string): Promise<ResolveFunctionResult | null> {
    try {
      return await this.options.resolveId(id, importer)
    } catch (cause) {
      if (cause instanceof EnvironmentTeardownError) {
        throw this.createTeardownError('resolve', cause, id, importer)
      }
      throw cause
    }
  }

  async invoke(event: any): Promise<{ result: any } | { error: any }> {
    if (event.type !== 'custom') {
      return { error: new Error(`Vitest Module Runner doesn't support Vite HMR events.`) }
    }
    if (event.event !== 'vite:invoke') {
      return { error: new Error(`Vitest Module Runner doesn't support ${event.event} event.`) }
    }
    const { name, data } = event.data
    if (name === 'getBuiltins') {
      // we return an empty array here to avoid client-side builtin check,
      // as we need builtins to go through `fetchModule`
      return { result: [] }
    }
    if (name === 'resetBundledDevClient') {
      // the server doesn't track module runners, they only need to import the entry again
      return { result: undefined }
    }
    if (name !== 'fetchModule') {
      return { error: new Error(`Unknown method: ${name}. Expected "fetchModule".`) }
    }
    try {
      const result = await this.options.fetchModule(...(data as Parameters<FetchFunction>))
      return { result: this.options.inlineSourceMap ? withInlineSourceMap(result) : result }
    } catch (cause) {
      if (cause instanceof EnvironmentTeardownError) {
        const [id, importer] = data as Parameters<FetchFunction>
        return { error: this.createTeardownError('load', cause, id, importer) }
      }
      return { error: cause }
    }
  }

  private createTeardownError(
    action: 'load' | 'resolve',
    cause: EnvironmentTeardownError,
    id: string,
    importer: string | undefined,
  ): EnvironmentTeardownError {
    let message =
      `Cannot ${action} '${id}'${importer ? ` imported from ${importer}` : ''} after the environment was torn down. ` +
      `This is not a bug in Vitest.`

    const moduleNode = importer ? this.evaluatedModules.getModuleById(importer) : undefined
    const callstack = moduleNode ? this.callstacks.get(moduleNode) : undefined
    if (callstack) {
      message += ` The last recorded callstack:\n- ${[...callstack, importer, id].reverse().join('\n- ')}`
    }
    const error = new EnvironmentTeardownError(message)
    if (cause.stack) {
      error.stack = cause.stack.replace(cause.message, error.message)
    }
    return error
  }
}
