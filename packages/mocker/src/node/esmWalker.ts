import type { Node as _Node, Function as FunctionNode, Identifier, Literal, Pattern } from 'estree'

export type * from 'estree'

export type Positioned<T> = T & {
  start: number
  end: number
}

export type Node = Positioned<_Node>

export interface AnyNode {
  type: string
  start: number
  end: number
}

export type NodeOfType<N, Type extends string> = Extract<N, { type: Type }>

// the parents of a node, the nearest first, a node keeps its chain without a copy
export interface Parents<N = Node> {
  node: N
  next: Parents<N> | undefined
}

export interface Reference<N = Node> {
  id: NodeOfType<N, 'Identifier'>
  parents: Parents<N>
}

interface Visitors<N = Node> {
  // the walk does not enter the node
  isSkipped?: (node: N) => boolean
  // the statements of the program, of a block or of a `switch` case
  onStatements?: (statements: N[]) => void
  onImportMeta?: (node: NodeOfType<N, 'MetaProperty'>) => void
  onDynamicImport?: (node: NodeOfType<N, 'ImportExpression'>) => void
  onCallExpression?: (node: NodeOfType<N, 'CallExpression'>, parents: Parents<N>) => void
  // `await`, `for await` or `await using` outside of a function
  onTopLevelAwait?: () => void
}

type EsmWalker = <N extends AnyNode = Node>(root: N, visitors: Visitors<N>) => Reference<N>[]

const nodesInPattern = new WeakSet<object>()

export function isNodeInPattern(node: object): boolean {
  return nodesInPattern.has(node)
}

export function isFunctionNode(node: { type: string }): boolean {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  )
}

function isFunction(node: _Node): node is FunctionNode {
  return isFunctionNode(node)
}

function isBlock(node: _Node): boolean {
  return (
    node.type === 'BlockStatement' ||
    node.type === 'SwitchStatement' ||
    node.type === 'ForStatement' ||
    node.type === 'ForInStatement' ||
    node.type === 'ForOfStatement'
  )
}

export function findParent<N, S extends N>(
  parents: Parents<N> | undefined,
  predicate: (node: N) => node is S,
): S | undefined
export function findParent<N>(
  parents: Parents<N> | undefined,
  predicate: (node: N) => boolean,
): N | undefined
export function findParent<N>(
  parents: Parents<N> | undefined,
  predicate: (node: N) => boolean,
): N | undefined {
  for (let current = parents; current; current = current.next) {
    if (predicate(current.node)) {
      return current.node
    }
  }
}

// the statement of the program that contains the node
export function getTopLevelStatement<N>(parents: Parents<N>): N {
  let current = parents
  while (current.next?.next) {
    current = current.next
  }
  return current.node
}

export function isInDestructuringAssignment<N extends { type: string }>(
  parent: { type: string },
  parents: Parents<N> | undefined,
): boolean {
  if (parent.type === 'Property' || parent.type === 'ArrayPattern') {
    return !!findParent(parents, (node) => node.type === 'AssignmentExpression')
  }
  return false
}

// the `else` branch and the discriminant are not in the scope of their statement
function isSkippedParent(node: _Node, parent: _Node): boolean {
  return (
    (parent.type === 'IfStatement' && node === parent.alternate) ||
    (parent.type === 'SwitchStatement' && node === parent.discriminant)
  )
}

function isNode(value: unknown): value is Node {
  return (
    typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string'
  )
}

function traverse(
  node: Node,
  parent: Node | null,
  enter: (node: Node, parent: Node | null) => boolean | void,
  leave: (node: Node, parent: Node | null) => void,
): void {
  if (enter(node, parent) === false) {
    return
  }
  for (const key in node) {
    if (key === 'parent') {
      continue
    }
    const value: unknown = Reflect.get(node, key)
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) {
          traverse(item, node, enter, leave)
        }
      }
    } else if (isNode(value)) {
      traverse(value, node, enter, leave)
    }
  }
  leave(node, parent)
}

function walk(root: Node, visitors: Visitors): Reference[] {
  const {
    isSkipped,
    onStatements,
    onImportMeta,
    onDynamicImport,
    onCallExpression,
    onTopLevelAwait,
  } = visitors
  let parents: Parents | undefined
  const varKinds: string[] = []
  const scopeMap = new WeakMap<_Node, Set<string>>()
  const references: Reference[] = []

  const setScope = (node: _Node, name: string) => {
    let scopeIds = scopeMap.get(node)
    if (!scopeIds) {
      scopeIds = new Set()
      scopeMap.set(node, scopeIds)
    }
    scopeIds.add(name)
  }

  const isInScope = (name: string, parents: Parents | undefined) =>
    !!findParent(parents, (node) => !!scopeMap.get(node)?.has(name))

  const findParentScope = (isVar = false) => findParent(parents, isVar ? isFunction : isBlock)

  function handlePattern(pattern: Pattern, parentScope: _Node): void {
    if (pattern.type === 'Identifier') {
      setScope(parentScope, pattern.name)
    } else if (pattern.type === 'RestElement') {
      handlePattern(pattern.argument, parentScope)
    } else if (pattern.type === 'ObjectPattern') {
      for (const property of pattern.properties) {
        handlePattern(
          property.type === 'RestElement' ? property.argument : property.value,
          parentScope,
        )
      }
    } else if (pattern.type === 'ArrayPattern') {
      for (const element of pattern.elements) {
        if (element) {
          handlePattern(element, parentScope)
        }
      }
    } else if (pattern.type === 'AssignmentPattern') {
      handlePattern(pattern.left, parentScope)
    }
  }

  traverse(
    root,
    null,
    (node, parent) => {
      if (node.type === 'ImportDeclaration' || isSkipped?.(node)) {
        return false
      }
      if (onStatements) {
        if (
          node.type === 'Program' ||
          node.type === 'BlockStatement' ||
          node.type === 'StaticBlock'
        ) {
          onStatements(node.body as Node[])
        } else if (node.type === 'SwitchCase') {
          onStatements(node.consequent as Node[])
        }
      }
      if (parent && !isSkippedParent(node, parent)) {
        parents = { node: parent, next: parents }
      }
      if (node.type === 'VariableDeclaration') {
        varKinds.push(node.kind)
        if (node.kind === 'await using' && !findParent(parents, isFunction)) {
          onTopLevelAwait?.()
        }
      }
      if (node.type === 'CallExpression') {
        if (parents) {
          onCallExpression?.(node, parents)
        }
      } else if (node.type === 'MetaProperty') {
        if (node.meta.name === 'import') {
          onImportMeta?.(node)
        }
      } else if (node.type === 'ImportExpression') {
        onDynamicImport?.(node)
      } else if (
        (node.type === 'AwaitExpression' || (node.type === 'ForOfStatement' && node.await)) &&
        !findParent(parents, isFunction)
      ) {
        onTopLevelAwait?.()
      }

      if (node.type === 'Identifier') {
        if (
          parent &&
          parents &&
          !isInScope(node.name, parents) &&
          isRefIdentifier(node, parent, parents)
        ) {
          // a declaration after the identifier can still shadow it
          references.push({ id: node, parents })
        }
      } else if (isFunction(node)) {
        if (node.type === 'FunctionDeclaration' && node.id) {
          const parentScope = findParentScope()
          if (parentScope) {
            setScope(parentScope, node.id.name)
          }
        }
        if (node.type === 'FunctionExpression' && node.id) {
          setScope(node, node.id.name)
        }
        for (const param of node.params) {
          handlePattern(param, node)
        }
      } else if (node.type === 'ClassDeclaration' && node.id) {
        const parentScope = findParentScope()
        if (parentScope) {
          setScope(parentScope, node.id.name)
        }
      } else if (node.type === 'ClassExpression' && node.id) {
        setScope(node, node.id.name)
      } else if (node.type === 'Property' && parent?.type === 'ObjectPattern') {
        nodesInPattern.add(node)
      } else if (node.type === 'VariableDeclarator') {
        const parentFunction = findParentScope(varKinds[varKinds.length - 1] === 'var')
        if (parentFunction) {
          handlePattern(node.id, parentFunction)
        }
      } else if (node.type === 'CatchClause' && node.param) {
        handlePattern(node.param, node)
      }
    },
    (node, parent) => {
      if (parent && !isSkippedParent(node, parent)) {
        parents = parents?.next
      }
      if (node.type === 'VariableDeclaration') {
        varKinds.pop()
      }
    },
  )

  let count = 0
  for (const reference of references) {
    if (!isInScope(reference.id.name, reference.parents)) {
      references[count++] = reference
    }
  }
  references.length = count
  return references
}

/**
 * The scope analysis of Vite's `ssrTransform`. Returns the identifiers that read a binding
 * of the module scope or a global, in the order of the code. The walk reads every syntax tree
 * as ESTree nodes, the caller keeps the node types of its parser.
 */
export const esmWalker: EsmWalker = walk as unknown as EsmWalker

function isRefIdentifier(id: Identifier, parent: _Node, parents: Parents): boolean {
  if (
    parent.type === 'CatchClause' ||
    ((parent.type === 'VariableDeclarator' || parent.type === 'ClassDeclaration') &&
      parent.id === id)
  ) {
    return false
  }
  if (isFunction(parent)) {
    if (('id' in parent && parent.id === id) || parent.params.includes(id)) {
      return false
    }
  }
  if (parent.type === 'MethodDefinition' && !parent.computed) {
    return false
  }
  if (parent.type === 'PropertyDefinition' && !parent.computed) {
    return parent.value === id
  }
  if (parent.type === 'Property' && !parent.computed && parent.key === id) {
    return false
  }
  if (parent.type === 'Property' && nodesInPattern.has(parent) && parent.value === id) {
    return false
  }
  if (parent.type === 'ArrayPattern' && !isInDestructuringAssignment(parent, parents)) {
    return false
  }
  if (parent.type === 'MemberExpression' && parent.property === id && !parent.computed) {
    return false
  }
  if (
    (parent.type === 'LabeledStatement' ||
      parent.type === 'BreakStatement' ||
      parent.type === 'ContinueStatement') &&
    parent.label === id
  ) {
    return false
  }
  if (
    parent.type === 'MetaProperty' ||
    parent.type === 'ExportSpecifier' ||
    parent.type === 'ExportAllDeclaration'
  ) {
    return false
  }
  return id.name !== 'arguments'
}

export function getArbitraryModuleIdentifier(node: Identifier | Literal): string {
  return node.type === 'Identifier' ? node.name : node.raw!
}
