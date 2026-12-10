export interface TestCall {
  start: number
  end: number
  name: string
  type: 'suite' | 'test'
  mode: 'run' | 'skip' | 'only' | 'todo'
  dynamic: boolean
  concurrent: boolean | undefined
  tags: string[]
}

const INTERMEDIATE_CALL_PROPERTIES = new Set([
  'each',
  'for',
  'skipIf',
  'runIf',
  'extend',
  'scoped',
  'override',
])

function isTestFunctionName(name: string) {
  return name === 'it' || name === 'test' || name.startsWith('test') || name.endsWith('Test')
}

function isVitestFunctionName(name: string) {
  return name === 'describe' || name === 'suite' || isTestFunctionName(name)
}

function isStringNode(node: any): boolean {
  return (
    (node.type === 'Literal' && typeof node.value === 'string') ||
    node.type === 'TemplateLiteral' ||
    (node.type === 'BinaryExpression' &&
      node.operator === '+' &&
      (isStringNode(node.left) || isStringNode(node.right)))
  )
}

function isNumberNode(node: any): boolean {
  return (
    (node.type === 'Literal' && typeof node.value === 'number') ||
    (node.type === 'UnaryExpression' && node.operator === '-' && isNumberNode(node.argument))
  )
}

function isTaskNameNode(node: any): boolean {
  switch (node.type) {
    case 'Identifier':
    case 'MemberExpression':
      return true
    case 'ConditionalExpression':
      return isTaskNameNode(node.consequent) && isTaskNameNode(node.alternate)
    case 'LogicalExpression':
      return node.operator !== '&&' && isTaskNameNode(node.left) && isTaskNameNode(node.right)
    // an imported binding is transformed into `(0, __vite_ssr_import_0__.name)`
    case 'SequenceExpression': {
      const [e0, e1] = node.expressions
      return (
        node.expressions.length === 2 &&
        e0.type === 'Literal' &&
        e0.value === 0 &&
        isTaskNameNode(e1)
      )
    }
    default:
      return isStringNode(node) || isNumberNode(node)
  }
}

function getName(callee: any): string | null {
  if (!callee) {
    return null
  }
  if (callee.type === 'Identifier') {
    return callee.name
  }
  if (callee.type === 'CallExpression') {
    return getName(callee.callee)
  }
  if (callee.type === 'TaggedTemplateExpression') {
    return getName(callee.tag)
  }
  if (callee.type === 'MemberExpression') {
    // A computed access like `it[1].call(it[2])` is not a Vitest call.
    if (callee.computed) {
      return null
    }
    if (callee.object?.type === 'Identifier' && isVitestFunctionName(callee.object.name)) {
      return callee.object?.name
    }
    if (
      // direct call as `__vite_ssr_exports_0__.test()`
      callee.object?.name?.startsWith('__vite_ssr_') ||
      // Vitest's module mocker uses `__vi_import_N__` for mocked/dynamic imports
      // e.g. `__vi_import_0__.it()` when vi.mock is present in the file
      callee.object?.name?.startsWith('__vi_import_') ||
      // call as `__vite_ssr_exports_0__.Vitest.test`,
      // this is a special case for using Vitest namespaces popular in Effect
      (callee.object?.object?.name?.startsWith('__vite_ssr_') &&
        callee.object?.property?.name === 'Vitest')
    ) {
      return getName(callee.property)
    }
    // call as `__vite_ssr__.test.skip()` or `describe.concurrent.each()`
    return getName(callee.object)
  }
  // unwrap (0, ...)
  if (callee.type === 'SequenceExpression' && callee.expressions.length === 2) {
    const [e0, e1] = callee.expressions
    if (e0.type === 'Literal' && e0.value === 0) {
      return getName(e1)
    }
  }
  return null
}

interface PropertyCall {
  name: string
  callNode?: any
}

function getProperties(callee: any): PropertyCall[] {
  if (!callee) {
    return []
  }
  if (callee.type === 'Identifier') {
    return []
  }
  if (callee.type === 'CallExpression') {
    const props = getProperties(callee.callee)
    if (props.length > 0 && !props[props.length - 1].callNode) {
      props[props.length - 1].callNode = callee
    }
    return props
  }
  if (callee.type === 'TaggedTemplateExpression') {
    return getProperties(callee.tag)
  }
  if (callee.type === 'MemberExpression') {
    const props = getProperties(callee.object)
    if (callee.property?.name) {
      props.push({ name: callee.property.name })
    }
    return props
  }
  return []
}

function getStaticBooleanArgument(callNode: any): boolean | undefined {
  const arg = callNode?.arguments?.[0]
  if (callNode?.arguments?.length === 1 && arg?.type === 'Literal' && typeof arg.value === 'boolean') {
    return arg.value
  }
  return undefined
}

/**
 * Returns the test or the suite that a call defines, if the call looks like one.
 */
export function getTestCall(node: any, code: string): TestCall | undefined {
  const { callee } = node
  const name = getName(callee)
  if (!name || !isVitestFunctionName(name)) {
    return
  }
  const properties = getProperties(callee)
  const property = callee?.property?.name
  // intermediate calls like .each(), .for() will be picked up in the next iteration
  if (property && INTERMEDIATE_CALL_PROPERTIES.has(property)) {
    return
  }
  // skip properties on return values of calls - e.g., test('name', fn).skip()
  if (callee.type === 'MemberExpression' && callee.object?.type === 'CallExpression') {
    return
  }
  // derive mode from the full chain (handles any order like .skip.concurrent or .concurrent.skip)
  let mode: TestCall['mode'] = 'run'
  for (const { name: prop, callNode } of properties) {
    if (prop === 'skip' || prop === 'only' || prop === 'todo') {
      mode = prop
    } else if (prop === 'skipIf' || prop === 'runIf') {
      const condition = getStaticBooleanArgument(callNode)
      if (condition !== undefined) {
        const shouldSkip = prop === 'skipIf' ? condition : !condition
        mode = shouldSkip ? 'skip' : 'run'
      } else {
        mode = 'run'
      }
    }
  }
  let concurrent = properties.some(({ name: prop }) => prop === 'concurrent') || undefined

  // .each or (0, __vite_ssr_exports_0__.test)()
  const start =
    callee.type === 'CallExpression' ||
    callee.type === 'SequenceExpression' ||
    callee.type === 'TaggedTemplateExpression'
      ? callee.end
      : node.start

  const messageNode = node.arguments?.[0]
  if (messageNode == null || !isTaskNameNode(messageNode)) {
    return
  }

  let message: string
  if (messageNode.type === 'Literal' && typeof messageNode.value === 'number') {
    message = String(messageNode.value)
  } else if (messageNode.type === 'Literal' || messageNode.type === 'TemplateLiteral') {
    message = code.slice(messageNode.start + 1, messageNode.end - 1)
  } else {
    message = code.slice(messageNode.start, messageNode.end)
    if (message.endsWith('.name')) {
      message = message.slice(0, -5)
    }
  }

  if (message.startsWith('0,')) {
    message = message.slice(2)
  }

  message = message
    // vite 7+
    .replace(/\(0\s?,\s?__vite_ssr_import_\d+__.(\w+)\)/g, '$1')
    // vite <7
    .replace(/__(vite_ssr_import|vi_import)_\d+__\./g, '')
    // Vitest module mocker injects these
    .replace(/__vi_import_\d+__\./g, '')

  const parentCalleeName =
    typeof callee?.callee === 'object' &&
    callee?.callee.type === 'MemberExpression' &&
    callee?.callee.property?.name
  let dynamic = parentCalleeName === 'each' || parentCalleeName === 'for'
  if (!dynamic && callee.type === 'TaggedTemplateExpression') {
    const property = callee.tag?.property?.name
    dynamic = property === 'each' || property === 'for'
  }

  // Extract options from the second argument if it's an options object
  const tags: string[] = []
  const secondArg = node.arguments?.[1]
  if (secondArg?.type === 'ObjectExpression') {
    for (const prop of (secondArg.properties || []) as any[]) {
      if (prop.type !== 'Property' || prop.key?.type !== 'Identifier') {
        continue
      }
      const keyName = prop.key.name
      if (keyName === 'tags') {
        const tagsValue = prop.value
        if (tagsValue?.type === 'Literal' && typeof tagsValue.value === 'string') {
          tags.push(tagsValue.value)
        } else if (tagsValue?.type === 'ArrayExpression') {
          for (const element of tagsValue.elements || []) {
            if (element?.type === 'Literal' && typeof element.value === 'string') {
              tags.push(element.value)
            }
          }
        }
      } else if (prop.value?.type === 'Literal') {
        if (
          (keyName === 'skip' || keyName === 'only' || keyName === 'todo') &&
          prop.value.value === true
        ) {
          mode = keyName
        } else if (keyName === 'concurrent' && typeof prop.value.value === 'boolean') {
          concurrent = prop.value.value
        }
      }
    }
  }

  return {
    start,
    end: node.end,
    name: message,
    type:
      properties.some(({ name: prop }) => prop === 'describe' || prop === 'suite') || !isTestFunctionName(name)
        ? 'suite'
        : 'test',
    mode,
    dynamic,
    concurrent,
    tags,
  }
}
