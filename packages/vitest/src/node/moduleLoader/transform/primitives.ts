import type { ESTree } from 'vite'
import { isKnownGlobalProperty } from './knownGlobals'

type Node = ESTree.Node
type TopLevelStatement = ESTree.Program['body'][number]

// `simple` is a boolean, a number, `null` or `undefined`
export type PrimitiveType = 'string' | 'bigint' | 'simple'

const COMPARISONS = new Set(['==', '!=', '===', '!==', '<', '<=', '>', '>=', 'in', 'instanceof'])

/**
 * The types of the top-level constants with a primitive value, in source order.
 */
export function getPrimitiveConstants(body: TopLevelStatement[]): Map<string, PrimitiveType> {
  const constants = new Map<string, PrimitiveType>()
  for (const statement of body) {
    const node = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement
    if (node?.type !== 'VariableDeclaration' || node.kind !== 'const') {
      continue
    }
    for (const { id, init } of node.declarations) {
      const type = init && getPrimitiveType(init, constants)
      if (type && id.type === 'Identifier') {
        constants.set(id.name, type)
      }
    }
  }
  return constants
}

/**
 * The type of the value if it is a primitive for sure. The conversion of an object can call its
 * methods, and the conversion of a Symbol throws.
 */
export function getPrimitiveType(
  node: Node,
  constants: Map<string, PrimitiveType>,
): PrimitiveType | undefined {
  const getType = (node: Node) => getPrimitiveType(node, constants)
  switch (node.type) {
    case 'Literal':
      if ('bigint' in node) {
        return 'bigint'
      }
      if ('regex' in node) {
        return undefined
      }
      return typeof node.value === 'string' ? 'string' : 'simple'
    case 'TemplateLiteral':
      return 'string'
    case 'Identifier':
      return node.name === 'undefined' ? 'simple' : constants.get(node.name)
    case 'UnaryExpression':
      if (node.operator === 'typeof') {
        return 'string'
      }
      if (node.operator === '-' || node.operator === '~') {
        const type = getType(node.argument)
        return type === 'string' ? 'simple' : type
      }
      return 'simple'
    case 'BinaryExpression': {
      if (COMPARISONS.has(node.operator)) {
        return 'simple'
      }
      const left = getType(node.left)
      const right = getType(node.right)
      if (!left || !right) {
        return undefined
      }
      if (node.operator === '+' && (left === 'string' || right === 'string')) {
        return 'string'
      }
      return left === 'bigint' ? 'bigint' : 'simple'
    }
    case 'LogicalExpression':
      return mergeTypes(getType(node.left), getType(node.right))
    case 'ConditionalExpression':
      return mergeTypes(getType(node.consequent), getType(node.alternate))
    case 'SequenceExpression':
      return getType(node.expressions[node.expressions.length - 1])
    case 'MemberExpression':
      // the constants of `Math` and `Number`, the methods are functions
      return !node.computed &&
        node.object.type === 'Identifier' &&
        (node.object.name === 'Math' || node.object.name === 'Number') &&
        node.property.type === 'Identifier' &&
        /^[A-Z][A-Z\d_]*$/.test(node.property.name) &&
        isKnownGlobalProperty(node.object.name, node.property.name)
        ? 'simple'
        : undefined
  }
}

function mergeTypes(
  left: PrimitiveType | undefined,
  right: PrimitiveType | undefined,
): PrimitiveType | undefined {
  return left === right ? left : undefined
}

// the operator converts its operands without an error and without a call
export function isSafeBinaryOperator(
  operator: string,
  left: PrimitiveType | undefined,
  right: PrimitiveType | undefined,
): boolean {
  if (COMPARISONS.has(operator)) {
    return true
  }
  if (!left || !right) {
    return false
  }
  if (operator === '+' && (left === 'string' || right === 'string')) {
    return true
  }
  // `1n / 0n`, `2n ** -1n` and `1n >>> 0n` throw
  return left === 'bigint' || right === 'bigint'
    ? left === right && ['+', '-', '*', '&', '|', '^'].includes(operator)
    : true
}
