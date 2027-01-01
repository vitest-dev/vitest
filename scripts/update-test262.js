// Copies the module tests of https://github.com/tc39/test262 to `test/e2e/fixtures/test262`.
// Usage: node scripts/update-test262.js [commit]
import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseMetadata, runCase } from '../test/e2e/fixtures/test262/run-case.js'

const fixtures = join(import.meta.dirname, '../test/e2e/fixtures/test262')
const commitFile = join(fixtures, 'COMMIT')

const directories = [
  'module-code',
  'import',
  'export',
  'expressions/dynamic-import',
  'expressions/import.meta',
]

// Node.js does not support them, so it cannot tell if the test works
const plannedFeatures = ['import-defer', 'import-text', 'import-bytes']
const ignoredFeatures = ['source-phase-imports', 'source-phase-imports-module-source']

const ignoredFiles = [
  // the same checks in every place where the syntax is valid
  /^module-code\/top-level-await\/syntax\//,
  /^expressions\/dynamic-import\/(?:syntax|assignment-expression)\//,
  /^expressions\/dynamic-import\/catch\/(?!top-level-import-catch-)/,
  /^expressions\/dynamic-import\/usage\/(?!top-level-import-then-)/,
  // the same checks as `await-ns-*`
  /^expressions\/dynamic-import\/namespace\/promise-then-ns-/,
  // replaces the global `Promise`, the worker of Vitest cannot exit without it
  /^expressions\/dynamic-import\/returns-promise\.js$/,
]

function isCandidate(file, code) {
  if (ignoredFiles.some((pattern) => pattern.test(file))) {
    return false
  }
  const { flags, features, negative } = parseMetadata(code)
  if (
    negative?.phase === 'parse' ||
    flags.includes('noStrict') ||
    flags.includes('raw') ||
    features.some((feature) => ignoredFeatures.includes(feature))
  ) {
    return false
  }
  return !isPlanned(code) || !flags.includes('generated')
}

function isPlanned(code) {
  return parseMetadata(code).features.some((feature) => plannedFeatures.includes(feature))
}

function passesInNode(root, file) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [fileURLToPath(import.meta.url), '--run', root, file],
      { timeout: 20_000 },
      (error) => resolve(!error),
    )
  })
}

async function filterAsync(values, predicate) {
  const results = []
  const queue = values.entries()
  await Promise.all(
    Array.from({ length: os.availableParallelism() }, async () => {
      for (const [index, value] of queue) {
        results[index] = await predicate(value)
      }
    }),
  )
  return values.filter((_, index) => results[index])
}

// the files that the tests import have `_FIXTURE` in the name
function addImports(root, file, files) {
  if (files.has(file) || !fs.existsSync(join(root, file))) {
    return
  }
  files.add(file)
  for (const [specifier] of fs
    .readFileSync(join(root, file), 'utf8')
    .matchAll(/[\w./-]*_FIXTURE[\w.]*/g)) {
    addImports(root, join(dirname(file), specifier), files)
  }
}

async function update(commit) {
  const root = fs.mkdtempSync(join(fs.realpathSync(os.tmpdir()), 'test262-'))
  try {
    const response = await fetch(`https://codeload.github.com/tc39/test262/tar.gz/${commit}`)
    if (!response.ok) {
      throw new Error(`Cannot download test262: ${response.status}`)
    }
    const archive = join(root, 'test262.tgz')
    fs.writeFileSync(archive, Buffer.from(await response.arrayBuffer()))
    const prefix = `test262-${commit}`
    const paths = ['LICENSE', 'harness', ...directories.map((name) => `test/language/${name}`)]
    execFileSync('tar', ['-xzf', archive, '-C', root, ...paths.map((path) => `${prefix}/${path}`)])
    fs.renameSync(join(root, prefix, 'test/language'), join(root, 'language'))
    fs.renameSync(join(root, prefix, 'harness'), join(root, 'harness'))
    fs.writeFileSync(join(root, 'package.json'), '{ "type": "module" }')

    const language = join(root, 'language')
    const read = (file) => fs.readFileSync(join(language, file), 'utf8')
    const candidates = directories
      .flatMap((directory) => fs.globSync(`${directory}/**/*.js`, { cwd: language }))
      .map((file) => file.replaceAll('\\', '/'))
      .filter((file) => !file.includes('_FIXTURE') && isCandidate(file, read(file)))
      .sort()
    const tests = await filterAsync(
      candidates,
      (file) => isPlanned(read(file)) || passesInNode(root, file),
    )

    const files = new Set()
    const harness = new Set(['assert.js', 'sta.js'])
    for (const file of tests) {
      addImports(language, file, files)
      for (const name of parseMetadata(read(file)).includes) {
        harness.add(name)
      }
    }
    for (const directory of ['harness', 'language']) {
      fs.rmSync(join(fixtures, directory), { recursive: true, force: true })
    }
    const copy = (from, to) => {
      fs.mkdirSync(dirname(to), { recursive: true })
      fs.copyFileSync(from, to)
    }
    for (const file of files) {
      copy(join(language, file), join(fixtures, 'language', file))
    }
    for (const name of harness) {
      copy(join(root, 'harness', name), join(fixtures, 'harness', name))
    }
    copy(join(root, prefix, 'LICENSE'), join(fixtures, 'LICENSE'))
    fs.writeFileSync(commitFile, `${commit}\n`)
    console.log(
      `${tests.length} of ${candidates.length} tests, ${files.size + harness.size} files in ${relative(process.cwd(), fixtures)}`,
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

if (process.argv[2] === '--run') {
  const [root, file] = process.argv.slice(3)
  process.on('unhandledRejection', () => {})
  const passed = await runCase(
    root,
    file,
    () => import(pathToFileURL(join(root, 'language', file))),
  ).then(
    () => true,
    () => false,
  )
  process.exit(passed ? 0 : 1)
} else {
  await update(process.argv[2] ?? fs.readFileSync(commitFile, 'utf8').trim())
}
