import type { ESTree } from 'vite'
import type { PrimitiveType } from './primitives'
import {
  isErrorConstructor,
  isKnownGlobal,
  isKnownGlobalProperty,
  isKnownObjectPrototypeProperty,
  isPureGlobalMethod,
} from './knownGlobals'
import { getPrimitiveType, isSafeBinaryOperator } from './primitives'

type Node = ESTree.Node
type TopLevelStatement = ESTree.Program['body'][number]

const PURE_ANNOTATION_RE = /\/\*\s*[#@]__PURE__\s*\*\/\s*$/

export interface PurityContext {
  code: string
  // the top-level bindings and the imports of the module
  declared: Set<string>
  // the top-level constants with a primitive value
  constants: Map<string, PrimitiveType>
  propertyReadSideEffects: boolean
  unknownGlobalSideEffects: boolean
}

export function isPureModuleStatement(node: TopLevelStatement, context: PurityContext): boolean {
  switch (node.type) {
    case 'ImportDeclaration':
    case 'ExportAllDeclaration':
      return true
    case 'ExportNamedDeclaration':
      return !node.declaration || isPure(node.declaration, context)
    case 'ExportDefaultDeclaration':
      return node.declaration.type === 'FunctionDeclaration' || isPure(node.declaration, context)
    default:
      return isPure(node, context)
  }
}

function isPureKey(key: Node, context: PurityContext): boolean {
  return key.type === 'PrivateIdentifier' || isPure(key, context)
}

function isPureClass(node: ESTree.Class, context: PurityContext): boolean {
  if (node.decorators.length || (node.superClass && !isPure(node.superClass, context))) {
    return false
  }
  return node.body.body.every((element) => {
    if (element.type === 'StaticBlock') {
      return false
    }
    if (element.type === 'TSIndexSignature') {
      return true
    }
    if (element.decorators.length || (element.computed && !isPureKey(element.key, context))) {
      return false
    }
    if (
      (element.type === 'PropertyDefinition' || element.type === 'AccessorProperty') &&
      element.static
    ) {
      return isPure(element.value, context)
    }
    return true
  })
}

// statements and expressions without side effects when the module runs, with the rules of rolldown
function isPure(node: Node | null | undefined, context: PurityContext): boolean {
  if (!node) {
    return true
  }
  switch (node.type) {
    case 'EmptyStatement':
    case 'FunctionDeclaration':
    case 'Literal':
    case 'PrivateIdentifier':
    case 'ThisExpression':
    case 'Super':
    case 'MetaProperty':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      return true
    case 'Identifier':
      // a read of a global that does not exist throws
      return (
        context.declared.has(node.name) ||
        !context.unknownGlobalSideEffects ||
        isKnownGlobal(node.name)
      )
    case 'ExpressionStatement':
      return node.directive != null
    case 'VariableDeclaration':
      return (
        node.kind !== 'using' &&
        node.kind !== 'await using' &&
        node.declarations.every(
          (declarator) => declarator.id.type === 'Identifier' && isPure(declarator.init, context),
        )
      )
    case 'ClassDeclaration':
    case 'ClassExpression':
      return isPureClass(node, context)
    case 'TemplateLiteral':
      return node.expressions.every(
        (expression) =>
          !!getPrimitiveType(expression, context.constants) && isPure(expression, context),
      )
    case 'ArrayExpression':
      return node.elements.every(
        (element) =>
          element == null || (element.type !== 'SpreadElement' && isPure(element, context)),
      )
    case 'ObjectExpression':
      return node.properties.every(
        (property) =>
          property.type === 'Property' &&
          (!property.computed || isPureKey(property.key, context)) &&
          isPure(property.value, context),
      )
    case 'UnaryExpression':
      if (node.operator === 'delete') {
        return false
      }
      // `+` throws for a BigInt
      if (node.operator === '+' || node.operator === '-' || node.operator === '~') {
        const type = getPrimitiveType(node.argument, context.constants)
        if (!type || (type === 'bigint' && node.operator === '+')) {
          return false
        }
      }
      // `typeof` does not throw for a global that does not exist
      return (
        (node.operator === 'typeof' && node.argument.type === 'Identifier') ||
        isPure(node.argument, context)
      )
    case 'BinaryExpression':
      // `in` and `instanceof` throw for some right operands, and can call their methods
      return (
        node.operator !== 'in' &&
        node.operator !== 'instanceof' &&
        isSafeBinaryOperator(
          node.operator,
          getPrimitiveType(node.left, context.constants),
          getPrimitiveType(node.right, context.constants),
        ) &&
        isPure(node.left, context) &&
        isPure(node.right, context)
      )
    case 'LogicalExpression':
      return isPure(node.left, context) && isPure(node.right, context)
    case 'ConditionalExpression':
      return (
        isPure(node.test, context) &&
        isPure(node.consequent, context) &&
        isPure(node.alternate, context)
      )
    case 'SequenceExpression':
      return node.expressions.every((expression) => isPure(expression, context))
    case 'MemberExpression':
      return isPureMember(node, context)
    case 'ChainExpression':
      return isPure(node.expression, context)
    case 'CallExpression':
    case 'NewExpression': {
      if (
        !node.arguments.every(
          (argument) => argument.type !== 'SpreadElement' && isPure(argument, context),
        )
      ) {
        return false
      }
      if (PURE_ANNOTATION_RE.test(context.code.slice(Math.max(0, node.start - 64), node.start))) {
        return true
      }
      return node.type === 'CallExpression'
        ? isPureGlobalCall(node, context)
        : isPureGlobalConstructor(node, context)
    }
    default:
      return false
  }
}

// a property can have a getter, and a read from `null` or `undefined` throws
function isPureMember(node: ESTree.MemberExpression, context: PurityContext): boolean {
  if (node.computed && !isPure(node.property, context)) {
    return false
  }
  const object = node.object
  // the module loader creates `import.meta`
  if (object.type === 'MetaProperty') {
    return true
  }
  if (!context.propertyReadSideEffects) {
    return isPure(object, context)
  }
  if (node.computed || node.property.type !== 'Identifier') {
    return false
  }
  const property = node.property.name
  if (object.type === 'Identifier') {
    return !context.declared.has(object.name) && isKnownGlobalProperty(object.name, property)
  }
  // `Object.prototype.hasOwnProperty`
  return (
    object.type === 'MemberExpression' &&
    !object.computed &&
    object.object.type === 'Identifier' &&
    object.object.name === 'Object' &&
    !context.declared.has('Object') &&
    object.property.type === 'Identifier' &&
    object.property.name === 'prototype' &&
    isKnownObjectPrototypeProperty(property)
  )
}

const PURE_GLOBAL_FUNCTIONS = new Set([
  'Boolean',
  'Date',
  'Object',
  'String',
  'escape',
  'isFinite',
  'isNaN',
  'parseFloat',
  'parseInt',
])
const COLLECTIONS = new Set(['Map', 'Set', 'WeakMap', 'WeakSet'])
const TYPED_ARRAYS = new Set([
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
])

// the callee is the global: the module does not declare the name
function isPureGlobalCall(node: ESTree.CallExpression, context: PurityContext): boolean {
  const callee = node.callee
  const args = node.arguments
  if (callee.type === 'Identifier') {
    const name = callee.name
    if (context.declared.has(name)) {
      return false
    }
    if (name === 'Symbol' || name === 'Number' || isErrorConstructor(name)) {
      return isNotSymbol(args[0])
    }
    if (name === 'RegExp') {
      return isValidRegExp(args)
    }
    return PURE_GLOBAL_FUNCTIONS.has(name) && !args.some(isBigInt)
  }
  if (
    callee.type !== 'MemberExpression' ||
    callee.computed ||
    callee.object.type !== 'Identifier' ||
    callee.property.type !== 'Identifier' ||
    context.declared.has(callee.object.name)
  ) {
    return false
  }
  const global = callee.object.name
  const method = callee.property.name
  if (global === 'Object' && method === 'freeze') {
    // no other code has the new object
    return (
      args.length === 1 &&
      (args[0].type === 'ObjectExpression' || args[0].type === 'ArrayExpression')
    )
  }
  if (global === 'Object' && method === 'create') {
    return args.length === 1 && (isNullish(args[0]) || args[0].type === 'ObjectExpression')
  }
  if (global === 'Symbol' && method === 'for') {
    return isNotSymbol(args[0])
  }
  return isPureGlobalMethod(global, method)
}

function isPureGlobalConstructor(node: ESTree.NewExpression, context: PurityContext): boolean {
  const callee = node.callee
  if (callee.type !== 'Identifier' || context.declared.has(callee.name)) {
    return false
  }
  const name = callee.name
  const [first, second] = node.arguments
  if (COLLECTIONS.has(name)) {
    // the constructor iterates any other argument
    if (!first || isNullish(first)) {
      return true
    }
    return (
      first.type === 'ArrayExpression' &&
      (name === 'Set' ||
        name === 'WeakSet' ||
        first.elements.every((element) => element?.type === 'ArrayExpression'))
    )
  }
  if (isErrorConstructor(name)) {
    return isNotSymbol(first) && (!second || second.type === 'ObjectExpression')
  }
  if (name === 'RegExp') {
    return isValidRegExp(node.arguments)
  }
  if (name === 'String' || name === 'Number') {
    return isNotSymbol(first)
  }
  if (name === 'Date' || TYPED_ARRAYS.has(name)) {
    return !first || (first.type === 'Literal' && !isBigInt(first))
  }
  return name === 'Object' || name === 'Boolean'
}

// the conversion of a Symbol to a string or a number throws
function isNotSymbol(node: Node | undefined): boolean {
  return !node || node.type === 'Literal' || node.type === 'TemplateLiteral'
}

function isBigInt(node: Node): boolean {
  return node.type === 'Literal' && 'bigint' in node
}

function isNullish(node: Node): boolean {
  return (
    (node.type === 'Literal' && node.value === null && !('regex' in node) && !isBigInt(node)) ||
    (node.type === 'Identifier' && node.name === 'undefined')
  )
}

// a pattern or flags that are not valid throw
function isValidRegExp(args: Node[]): boolean {
  const values: string[] = []
  for (const arg of args.slice(0, 2)) {
    if (arg.type !== 'Literal' || typeof arg.value !== 'string') {
      return false
    }
    values.push(arg.value)
  }
  try {
    // oxlint-disable-next-line no-new
    new RegExp(values[0], values[1])
    return true
  } catch {
    return false
  }
}
