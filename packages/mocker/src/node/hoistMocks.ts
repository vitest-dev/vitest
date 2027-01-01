import type { ImportDeclaration } from 'estree'
import type { Rollup } from 'vite'
import type { Node, Positioned } from './esmWalker'
import type { StaticMockCall } from './mockCalls'
import { TraceMap } from '@jridgewell/trace-mapping'
import MagicString from 'magic-string'
import {
  esmWalker,
  getTopLevelStatement,
  isInDestructuringAssignment,
  isNodeInPattern,
} from './esmWalker'
import { createMockApiCheck, createMockCallCollector, getNodeTail } from './mockCalls'

export type { StaticMockCall }

export interface HoistMocksOptions {
  onStaticMock?: (call: StaticMockCall) => void
  /**
   * List of modules that should always be imported before compiler hints.
   * @default 'vitest'
   */
  hoistedModule?: string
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
  globalThisAccessor?: string
  regexpHoistable?: RegExp
  codeFrameGenerator?: CodeFrameGenerator
  magicString?: () => MagicString
  /**
   * Root of the project
   * @default process.cwd()
   */
  root?: string
  getMap?: () => Rollup.SourceMap
}

const regexpHoistable =
  /\b(?:vi|vitest)\s*\.\s*(?:mock|unmock|hoisted|doMock|doUnmock|importActual|requireActual)\s*\(/
const hashbangRE = /^#!.*\n/

// Public redistributions of Vitest that re-export its mocking API (`vi`)
// verbatim under their own specifier. Imports from these are treated as the
// hoisted module so `vi.mock()` is hoisted for e.g.
// `import { vi } from 'vite-plus/test'`, exactly as it is for `vitest`.
const REDISTRIBUTED_HOISTED_MODULES = ['vite-plus/test']

// this is a fork of Vite SSR transform
export function hoistMocks(
  code: string,
  id: string,
  parse: (code: string) => any,
  options: HoistMocksOptions = {},
): MagicString | undefined {
  const needHoisting = (options.regexpHoistable || regexpHoistable).test(code)

  if (!needHoisting) {
    return
  }

  const s = options.magicString?.() || new MagicString(code)

  let ast: any
  try {
    ast = parse(code)
  } catch (err) {
    console.error(`Cannot parse ${id}:\n${(err as any).message}.`)
    return
  }

  const { hoistedModule = 'vitest' } = options

  // hoist at the start of the file, after the hashbang
  const hashbangEnd = hashbangRE.exec(code)?.[0].length ?? 0
  let hoistIndex = hashbangEnd

  let hoistedModuleImported = false

  let uid = 0
  const idToImportMap = new Map<string, string>()
  const exportedLocalNames = new Set<string>()

  const imports: {
    node: Positioned<ImportDeclaration>
    id: string
  }[] = []

  // this will transform import statements into dynamic ones, if there are imports
  // it will keep the import as is, if we don't need to mock anything
  // in browser environment it will wrap the module value with "vitest_wrap_module" function
  // that returns a proxy to the module so that named exports can be mocked
  function defineImport(
    importNode: ImportDeclaration & {
      start: number
      end: number
    },
  ) {
    const source = importNode.source.value as string
    // always hoist vitest import to top of the file, so
    // "vi" helpers can access it. Vitest redistributions that re-export the
    // mocking API under their own specifier are recognized the same way.
    if (hoistedModule === source || REDISTRIBUTED_HOISTED_MODULES.includes(source)) {
      hoistedModuleImported = true
      return
    }
    const importId = `__vi_import_${uid++}__`
    imports.push({ id: importId, node: importNode })

    return importId
  }

  // 1. check all import statements and record id -> importName map
  for (const node of ast.body as Node[]) {
    // import foo from 'foo' --> foo -> __import_foo__.default
    // import { baz } from 'foo' --> baz -> __import_foo__.baz
    // import * as ok from 'foo' --> ok -> __import_foo__
    if (node.type === 'ImportDeclaration') {
      const importId = defineImport(node)
      if (!importId) {
        continue
      }
      for (const spec of node.specifiers) {
        if (spec.type === 'ImportSpecifier') {
          if (spec.imported.type === 'Identifier') {
            idToImportMap.set(spec.local.name, `${importId}.${spec.imported.name}`)
          } else {
            idToImportMap.set(
              spec.local.name,
              `${importId}[${JSON.stringify(spec.imported.value as string)}]`,
            )
          }
        } else if (spec.type === 'ImportDefaultSpecifier') {
          idToImportMap.set(spec.local.name, `${importId}.default`)
        } else {
          // namespace specifier
          idToImportMap.set(spec.local.name, importId)
        }
      }
    }
    // export { baz } --> const baz = __import_foo__.baz
    if (node.type === 'ExportNamedDeclaration' && !node.source) {
      for (const spec of node.specifiers) {
        if (spec.local.type === 'Identifier') {
          exportedLocalNames.add(spec.local.name)
        }
      }
    }
  }

  const declaredConst = new Set<string>(exportedLocalNames)

  const getMap = options.getMap
  const collector = createMockCallCollector<Node>(code, id, {
    utilsObjectNames: options.utilsObjectNames,
    hoistableMockMethodNames: options.hoistableMockMethodNames,
    dynamicImportMockMethodNames: options.dynamicImportMockMethodNames,
    hoistedMethodNames: options.hoistedMethodNames,
    onStaticMock: options.onStaticMock,
    onImportArgument(argument, source) {
      s.overwrite(argument.start, argument.end, s.slice(source.start, source.end))
    },
    codeFrameGenerator: options.codeFrameGenerator,
    root: options.root,
    getMap: getMap && (() => new TraceMap(getMap() as any)),
  })

  const references = esmWalker<Node>(ast, {
    onCallExpression: collector.onCallExpression,
  })

  if (!collector.hasMockApiCall()) {
    return
  }

  const hoistedMocks = collector.getHoistedMocks(ast)

  for (const { id, parents } of references) {
    const binding = idToImportMap.get(id.name)
    if (!binding) {
      continue
    }
    const parent = parents.node
    if (
      parent.type === 'Property' &&
      !parent.computed &&
      parent.shorthand &&
      (!isNodeInPattern(parent) || isInDestructuringAssignment(parent, parents))
    ) {
      // { foo } -> { foo: __import_x__.foo }
      s.appendLeft(id.end, `: ${binding}`)
    } else if (parent.type === 'ClassDeclaration' && id === parent.superClass) {
      if (!declaredConst.has(id.name)) {
        declaredConst.add(id.name)
        const topNode = getTopLevelStatement(parents)
        s.prependRight(topNode.start, `const ${id.name} = ${binding};\n`)
      }
    } else if (
      // don't transform class name identifier
      !(parent.type === 'ClassExpression' && id === parent.id)
    ) {
      s.update(id.start, id.end, binding)
    }
  }

  // hoist vi.mock/vi.hoisted
  for (const { node, condition } of hoistedMocks) {
    const end = getNodeTail(code, node)
    if (condition) {
      // `var` keeps the declared names visible outside of the `if` block
      if (node.type === 'VariableDeclaration') {
        s.update(node.start, node.start + node.kind.length, 'var')
      }
      s.prependRight(node.start, `if (${s.slice(condition.start, condition.end)}) { `)
      s.appendLeft(node.end, ' }')
    }
    // don't hoist into itself if it's already at the top
    if (hoistIndex === end || hoistIndex === node.start) {
      hoistIndex = end
    } else {
      s.move(node.start, end, hoistIndex)
    }
  }

  // hoist actual dynamic imports last so they are inserted after all hoisted mocks
  for (const { node: importNode, id: importId } of imports) {
    const source = importNode.source.value as string

    const sourceString = JSON.stringify(source)
    let importLine = `const ${importId} = await `
    if (options.globalThisAccessor) {
      importLine += `globalThis[${options.globalThisAccessor}].wrapDynamicImport(() => import(${sourceString}));\n`
    } else {
      importLine += `import(${sourceString});\n`
    }

    const exportedBindings = importNode.specifiers
      .map((spec) => spec.local.name)
      .filter((name) => exportedLocalNames.has(name))
      .map((name) => `${name} = ${idToImportMap.get(name)}`)
    if (exportedBindings.length) {
      importLine += `const ${exportedBindings.join(', ')};\n`
    }

    s.update(importNode.start, importNode.end, importLine)

    if (importNode.start === hoistIndex) {
      // no need to hoist, but update hoistIndex to keep the order
      hoistIndex = importNode.end
    } else {
      // There will be an error if the module is called before it is imported,
      // so the module import statement is hoisted to the top
      s.move(importNode.start, importNode.end, hoistIndex)
    }
  }

  if (!hoistedModuleImported && hoistedMocks.length > 0) {
    const utilityImports = [...collector.usedUtils]
    // "vi" or "vitest" is imported from a module other than "vitest"
    if (utilityImports.some((name) => idToImportMap.has(name))) {
      s.appendLeft(hashbangEnd, createMockApiCheck(utilityImports))
    }
    // if "vi" or "vitest" are not imported at all, import them
    else if (utilityImports.length) {
      s.appendLeft(
        hashbangEnd,
        `import { ${utilityImports.join(', ')} } from ${JSON.stringify(hoistedModule)}\n`,
      )
    }
  }

  return s
}

interface CodeFrameGenerator {
  (node: Positioned<Node>, id: string, code: string): string
}
