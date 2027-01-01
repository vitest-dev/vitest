import type { TraceMap } from '@jridgewell/trace-mapping'
import type {
  AnyNode,
  ArrowFunctionExpression,
  AwaitExpression,
  BlockStatement,
  Expression,
  ExportNamedDeclaration,
  FunctionExpression,
  IfStatement,
  Node,
  NodeOfType,
  Parents,
  Positioned,
  SimpleCallExpression,
  SpreadElement,
  VariableDeclaration,
} from './esmWalker'
import { originalPositionFor } from '@jridgewell/trace-mapping'
import { relative } from 'pathe'
import { findParent } from './esmWalker'

export interface StaticMockCall {
  method: string
  specifier: string
  hasFactory: boolean
  /** the factory uses `importOriginal`, `importActual` or `requireActual` */
  factoryLoadsOriginal: boolean
  /** called without a factory or options, so the module is automocked or redirected to `__mocks__` */
  automock?: boolean
}

export interface HoistedMock<N = Node> {
  // `vi.mock()`, `await vi.hoisted()` or `const variable = vi.hoisted()`
  node: NodeOfType<N, 'CallExpression' | 'AwaitExpression' | 'VariableDeclaration'>
  // the test of the `if (import.meta.vitest)` statement around the node
  condition?: N
}

export interface MockCallCollectorOptions<N = Node> {
  /**
   * @default ["vi", "vitest"]
   */
  utilsObjectNames?: string[]
  /**
   * @default ["mock", "unmock"]
   */
  hoistableMockMethodNames?: string[]
  /**
   * @default ["mock", "unmock", "doMock", "doUnmock"]
   */
  dynamicImportMockMethodNames?: string[]
  /**
   * @default ["hoisted"]
   */
  hoistedMethodNames?: string[]
  /**
   * The methods that load a module by its path, `onStaticMock` reports them.
   * @default ["doUnmock", "importActual", "requireActual"]
   */
  staticPathMethodNames?: string[]
  onStaticMock?: (call: StaticMockCall) => void
  /**
   * The transform replaces the argument of `vi.mock(import('./path'))` with the source of the import.
   */
  onImportArgument?: (argument: N, source: N) => void
  codeFrameGenerator?: (node: N, id: string, code: string) => string
  /**
   * Root of the project
   * @default process.cwd()
   */
  root?: string
  getMap?: () => TraceMap | undefined
}

export interface MockCallCollector<N = Node> {
  /**
   * The visitor of `esmWalker`.
   */
  onCallExpression: (node: NodeOfType<N, 'CallExpression'>, parents: Parents<N>) => void
  /**
   * The calls that run before the imports of the module, in the order of the code.
   * Throws if the module cannot hoist one of them.
   */
  getHoistedMocks: (program: N) => HoistedMock<N>[]
  /**
   * The module calls a method that changes its code: a hoisted method or a method with an `import()` argument.
   */
  hasMockApiCall: () => boolean
  usedUtils: Set<string>
}

type CreateMockCallCollector = <N extends AnyNode = Node>(
  code: string,
  id: string,
  options?: MockCallCollectorOptions<N>,
) => MockCallCollector<N>

type CallNode = Positioned<SimpleCallExpression>
type HoistedNode = Positioned<SimpleCallExpression | AwaitExpression | VariableDeclaration>

function createCollector(
  code: string,
  id: string,
  options: MockCallCollectorOptions = {},
): MockCallCollector {
  const {
    utilsObjectNames = ['vi', 'vitest'],
    hoistableMockMethodNames = ['mock', 'unmock'],
    dynamicImportMockMethodNames = ['mock', 'unmock', 'doMock', 'doUnmock'],
    hoistedMethodNames = ['hoisted'],
    staticPathMethodNames = ['doUnmock', 'importActual', 'requireActual'],
    onStaticMock,
    onImportArgument,
  } = options

  const hoisted = new Map<Node, HoistedMock>()
  const inSourceBlocks = new Set<BlockStatement>()
  const usedUtils = new Set<string>()
  let hasMockApiCall = false

  function createSyntaxError(node: Node, message: string) {
    const _error = new SyntaxError(message)
    Error.captureStackTrace(_error, createSyntaxError)
    const serializedError: any = {
      name: 'SyntaxError',
      message: _error.message,
      stack: _error.stack,
    }
    if (options.codeFrameGenerator) {
      serializedError.frame = options.codeFrameGenerator(node, id, code)
    }
    return serializedError
  }

  function isImportMetaVitestCheck(node: Node): node is Positioned<IfStatement> {
    if (node.type !== 'IfStatement') {
      return false
    }
    const test = node.test as Positioned<Expression>
    return code.slice(test.start, test.end) === 'import.meta.vitest'
  }

  // in-source `vi.mock` and `vi.hoisted` run only when their file is the test file
  function addHoisted(node: HoistedNode, parents: Parents) {
    const guard = findParent(parents, isImportMetaVitestCheck)
    hoisted.set(node, { node, condition: guard && (guard.test as Node) })
    if (guard?.consequent.type === 'BlockStatement') {
      inSourceBlocks.add(guard.consequent)
    }
  }

  function assertNotDefaultExport(node: Node, parents: Parents, message: string) {
    const parent = parents.node
    const awaited = parent.type === 'AwaitExpression' && parent.argument === node
    const exported = awaited ? parents.next?.node : parent
    if (
      exported?.type === 'ExportDefaultDeclaration' &&
      exported.declaration === (awaited ? parent : node)
    ) {
      throw createSyntaxError(exported, message)
    }
  }

  // `const variable = vi.hoisted(() => {})`
  function getVariableDeclaration(
    node: Node,
    parents: Parents,
  ):
    | {
        declaration: Positioned<VariableDeclaration>
        exported?: Positioned<ExportNamedDeclaration>
      }
    | undefined {
    let current: Parents | undefined = parents
    let init = node
    if (current.node.type === 'AwaitExpression' && current.node.argument === node) {
      init = current.node
      current = current.next
    }
    const declarator = current?.node
    const declaration = current?.next?.node
    if (
      declarator?.type === 'VariableDeclarator' &&
      declaration?.type === 'VariableDeclaration' &&
      declaration.declarations[0] === declarator &&
      declarator.init === init
    ) {
      const exported = current?.next?.next?.node
      return {
        declaration,
        exported: exported?.type === 'ExportNamedDeclaration' ? exported : undefined,
      }
    }
  }

  // vi.mock(import('./path')) -> vi.mock('./path')
  // vi.mock(await import('./path')) -> vi.mock('./path')
  function reportImportArgument(node: CallNode) {
    const argument = node.arguments[0] as Positioned<Expression | SpreadElement> | undefined
    let source: Expression | undefined
    if (argument?.type === 'ImportExpression') {
      source = argument.source
    } else if (
      argument?.type === 'AwaitExpression' &&
      argument.argument.type === 'ImportExpression'
    ) {
      source = argument.argument.source
    }
    if (argument && source) {
      onImportArgument?.(argument, source as Node)
    }
  }

  function onCallExpression(node: CallNode, parents: Parents) {
    const callee = node.callee
    if (
      callee.type !== 'MemberExpression' ||
      callee.object.type !== 'Identifier' ||
      !utilsObjectNames.includes(callee.object.name) ||
      callee.property.type !== 'Identifier'
    ) {
      return
    }
    const utils = callee.object.name
    const methodName = callee.property.name
    usedUtils.add(utils)

    if (hoistableMockMethodNames.includes(methodName)) {
      hasMockApiCall = true
      const method = `${utils}.${methodName}`
      const message = `Cannot export the result of "${method}". Remove export declaration because "${method}" doesn't return anything.`
      assertNotDefaultExport(node, parents, message)
      const variable = getVariableDeclaration(node, parents)
      if (variable?.exported) {
        throw createSyntaxError(variable.exported, message)
      }
      if (onStaticMock) {
        const specifier = getStaticSpecifier(node.arguments[0])
        if (specifier != null) {
          // anything but an inline function may still load the original
          const factory =
            node.arguments[1]?.type === 'ArrowFunctionExpression' ||
            node.arguments[1]?.type === 'FunctionExpression'
              ? (node.arguments[1] as Positioned<ArrowFunctionExpression | FunctionExpression>)
              : undefined
          onStaticMock({
            method: methodName,
            specifier,
            hasFactory: factory != null,
            automock: node.arguments.length === 1,
            factoryLoadsOriginal:
              factory != null &&
              (factory.params.length > 0 ||
                /\b(?:importActual|requireActual)\b/.test(code.slice(factory.start, factory.end))),
          })
        }
      }
      if (dynamicImportMockMethodNames.includes(methodName)) {
        reportImportArgument(node)
      }
      addHoisted(node, parents)
    } else if (dynamicImportMockMethodNames.includes(methodName)) {
      hasMockApiCall = true
      reportImportArgument(node)
    }

    if (onStaticMock && staticPathMethodNames.includes(methodName)) {
      const specifier = getStaticSpecifier(node.arguments[0])
      if (specifier != null) {
        onStaticMock({
          method: methodName,
          specifier,
          hasFactory: false,
          factoryLoadsOriginal: false,
        })
      }
    }

    if (hoistedMethodNames.includes(methodName)) {
      hasMockApiCall = true
      const message =
        'Cannot export hoisted variable. You can control hoisting behavior by placing the import from this file first.'
      assertNotDefaultExport(node, parents, message)
      const variable = getVariableDeclaration(node, parents)
      if (variable) {
        if (variable.exported) {
          throw createSyntaxError(variable.exported, message)
        }
        // hoist "const variable = vi.hoisted(() => {})"
        addHoisted(variable.declaration, parents)
      } else {
        // hoist "await vi.hoisted(async () => {})" or "vi.hoisted(() => {})"
        const parent = parents.node
        addHoisted(
          parent.type === 'AwaitExpression' && parent.argument === node ? parent : node,
          parents,
        )
      }
    }
  }

  function getNodeName(node: Node) {
    const call = getNodeCall(node)
    const callee = call.callee
    if (
      callee?.type === 'MemberExpression' &&
      callee.property.type === 'Identifier' &&
      callee.object.type === 'Identifier'
    ) {
      const argument = call.arguments[0] as Positioned<Expression | SpreadElement> | undefined
      const argStr =
        argument && (argument.type === 'Literal' || argument.type === 'ImportExpression')
          ? code.slice(argument.start, argument.end)
          : ''
      return `${callee.object.name}.${callee.property.name}(${argStr})`
    }
    return '"hoisted method"'
  }

  function getHoistedMocks(program: Node): HoistedMock[] {
    if (!hasMockApiCall) {
      return []
    }

    // validate that the hoisted nodes are not inside each other
    const mocks = Array.from(hoisted.values())
    for (let i = 0; i < mocks.length; i++) {
      const node = mocks[i].node
      for (let j = i + 1; j < mocks.length; j++) {
        const otherNode = mocks[j].node
        const [outsideNode, insideNode] =
          node.start >= otherNode.start && node.end <= otherNode.end
            ? [otherNode, node]
            : otherNode.start >= node.start && otherNode.end <= node.end
              ? [node, otherNode]
              : []
        if (outsideNode && insideNode) {
          throw createSyntaxError(
            getNodeCall(insideNode),
            `Cannot call ${getNodeName(insideNode)} inside ${getNodeName(
              outsideNode,
            )}: both methods are hoisted to the top of the file and not actually called inside each other.`,
          )
        }
      }
    }

    // validate that hoisted nodes are defined on the top level of the module
    // or of an `if (import.meta.vitest)` block
    const invalidNodes = new Set<Node>(hoisted.keys())
    const topLevelNodes = [
      ...(program.type === 'Program' ? program.body : []),
      ...Array.from(inSourceBlocks).flatMap((block) => block.body),
    ] as Node[]
    for (const node of topLevelNodes) {
      invalidNodes.delete(node)
      if (node.type === 'ExpressionStatement') {
        invalidNodes.delete(node.expression as Node)
      }
    }

    if (invalidNodes.size) {
      const map = options.getMap?.()
      const plural = invalidNodes.size > 1
      const topLevel = inSourceBlocks.size
        ? 'the top level of the `if (import.meta.vitest)` block'
        : 'the top level'
      const file = relative(options.root || process.cwd(), id)
      const message = [
        `${invalidNodes.size} call${plural ? 's' : ''} in "${file}" ${plural ? 'were' : 'was'} defined outside of the module's top level scope:`,
        '',
        ...Array.from(invalidNodes, (invalidNode) => {
          const originalLocation =
            map && originalPositionFor(map, getPosition(code, invalidNode.start))
          const location =
            originalLocation?.column != null && originalLocation?.line != null
              ? ` at ${file}:${originalLocation.line}:${originalLocation.column + 1}`
              : ''
          return `- ${getNodeName(invalidNode)}${location}`
        }),
        '',
        `Although ${plural ? 'they appear nested, they' : 'it appears nested, it'} will be hoisted and executed before anything in this file. Move ${plural ? 'them' : 'it'} to ${topLevel} to reflect ${plural ? 'their' : 'its'} actual execution order.`,
        'See: https://vitest.dev/guide/mocking/modules#how-it-works',
      ].join('\n')
      throw new Error(message)
    }

    return mocks
  }

  return {
    onCallExpression,
    getHoistedMocks,
    hasMockApiCall: () => hasMockApiCall,
    usedUtils,
  }
}

/**
 * Finds the calls of the mock API during the walk of `esmWalker`: `vi.mock`, `vi.hoisted`
 * and the methods with a module path. The caller keeps the node types of its parser.
 */
export const createMockCallCollector: CreateMockCallCollector =
  createCollector as unknown as CreateMockCallCollector

function getNodeCall(node: Node): CallNode {
  if (node.type === 'VariableDeclaration') {
    const init = node.declarations[0]?.init
    if (init) {
      return getNodeCall(init as Node)
    }
  }
  if (node.type === 'AwaitExpression' && node.argument.type === 'CallExpression') {
    return getNodeCall(node.argument as Node)
  }
  return node as CallNode
}

// line starts at 1, column starts at 0
function getPosition(code: string, offset: number): { line: number; column: number } {
  let line = 1
  let lineStart = 0
  for (
    let index = code.indexOf('\n');
    index !== -1 && index < offset;
    index = code.indexOf('\n', index + 1)
  ) {
    line++
    lineStart = index + 1
  }
  return { line, column: offset - lineStart }
}

const API_NOT_FOUND_ERROR = `There are some problems in resolving the mocks API.
You may encounter this issue when importing the mocks API from another module other than 'vitest'.
To fix this issue you can either:
- import the mocks API directly from 'vitest'
- enable the 'globals' option`

/**
 * The code that throws if the module has none of the objects of the mock API, like `vi`.
 */
export function createMockApiCheck(names: string[]): string {
  return (
    `\nif (${names.map((name) => `typeof globalThis["${name}"] === "undefined"`).join(' && ')}) ` +
    `{ throw new Error(${JSON.stringify(API_NOT_FOUND_ERROR)}) }\n`
  )
}

/**
 * The end of the statement of a hoisted node, with its semicolon and line break.
 */
export function getNodeTail(code: string, node: { end: number }): number {
  let end = node.end
  if (code[node.end] === ';') {
    end += 1
  }
  if (code[node.end] === '\n') {
    return end + 1
  }
  if (code[node.end + 1] === '\n') {
    end += 1
  }
  return end
}

function getStaticSpecifier(node: Expression | SpreadElement | undefined): string | undefined {
  if (node?.type === 'AwaitExpression') {
    node = node.argument
  }
  if (node?.type === 'ImportExpression') {
    node = node.source
  }
  if (node?.type === 'Literal' && typeof node.value === 'string') {
    return node.value
  }
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0].value.cooked ?? undefined
  }
}
