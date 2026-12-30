import type { DependencyRecorder } from './recorder'
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks'
import fs from 'node:fs'
import module, { syncBuiltinESMExports } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, relative, resolve } from 'pathe'
import { ignoreReads, isIgnoringReads } from './ignoreReads'
import { isInside, observe } from './observe'

const { constants, existsSync, readdirSync, realpathSync, statSync } = fs

const targets = new Map<string, string>()

// the file without symlinks, or `undefined` if it does not exist
function getTarget(file: string): string | undefined {
  let target = targets.get(file)
  if (target == null) {
    try {
      target = resolve(realpathSync.native(file))
      targets.set(file, target)
    } catch {}
  }
  return target
}

/**
 * Records the files and directories inside of the roots that are read with `node:fs`.
 * Files that the tests create are not recorded.
 */
export function trackFileSystem(
  recorder: DependencyRecorder,
  roots: string[],
  nativeImports: boolean,
): void {
  if (nativeImports) {
    // Node.js reads the imported modules with the public methods
    module.registerHooks?.({
      load: (url, context, nextLoad) => ignoreReads(() => nextLoad(url, context)),
    })
  }

  // created, overwritten or moved by the current test file
  const written = new Set<string>()
  // only checked or listed by the current test file, its content was not read
  const checkedFiles = new Set<string>()
  recorder.onTestFileStart(() => {
    written.clear()
    checkedFiles.clear()
  })

  // Node.js can call the public methods while it removes a directory
  const removing = new AsyncLocalStorage<boolean>()

  const isTracked = (file: string, target: string) =>
    roots.some((root) => isInside(root, file) || isInside(root, target))

  const isWritten = (file: string) => {
    if (!written.size) {
      return false
    }
    for (let path = file; ; path = dirname(path)) {
      if (written.has(path)) {
        return true
      }
      if (path === dirname(path)) {
        return false
      }
    }
  }

  const read = (file: string, onlyChecked = false) => {
    const target = getTarget(file)
    if (
      !target ||
      isIgnoringReads() ||
      removing.getStore() ||
      !isTracked(file, target) ||
      isWritten(file) ||
      isWritten(target)
    ) {
      return
    }
    if (!onlyChecked) {
      checkedFiles.delete(file)
    } else if (!recorder.files.has(file)) {
      checkedFiles.add(file)
    }
    recorder.recordRead(file)
  }

  // an output of a previous run is not a dependency if the test only checks it before replacing it
  const forget = (file: string) => {
    for (const checked of checkedFiles) {
      if (isInside(file, checked)) {
        checkedFiles.delete(checked)
        recorder.files.delete(checked)
      }
    }
  }

  const readPath = ([path]: unknown[]) => {
    const file = toFile(path)
    if (file) {
      read(file)
    }
  }

  // a directory changes with its entries, which matters only when they are listed
  const readStats = ([path]: unknown[]) => {
    const file = toFile(path)
    if (file && getStats(file)?.isFile()) {
      read(file, true)
    }
  }

  const readEntries = (directory: string, includeFiles: boolean) => {
    const target = getTarget(directory)
    if (!target || !isTracked(directory, target)) {
      return
    }
    for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
      if (includeFiles || entry.isDirectory()) {
        read(resolve(entry.parentPath, entry.name), !includeFiles)
      }
    }
  }

  const readDirectory = ([path, options]: unknown[]) => {
    const directory = toFile(path)
    if (!directory) {
      return
    }
    read(directory, true)
    if (getOption(options, 'recursive')) {
      readEntries(directory, false)
    }
  }

  const create = (path: unknown) => {
    const file = toFile(path)
    if (file) {
      forget(file)
      written.add(file)
    }
  }

  const createMissing = (path: unknown) => {
    let file = toFile(path)
    if (!file || existsSync(file)) {
      return
    }
    // `recursive` also creates the parent directories
    while (dirname(file) !== file && !existsSync(dirname(file))) {
      file = dirname(file)
    }
    written.add(file)
  }

  const remove = ([path]: unknown[]) => {
    const file = toFile(path)
    if (file && !removing.getStore()) {
      forget(file)
    }
  }

  const readTree = (path: unknown) => {
    const file = toFile(path)
    if (!file) {
      return
    }
    read(file)
    if (getStats(file)?.isDirectory()) {
      readEntries(file, true)
    }
  }

  const createCopies = (source: unknown, destination: unknown) => {
    const from = toFile(source)
    const to = toFile(destination)
    if (!from || !to) {
      return
    }
    if (!getStats(from)?.isDirectory()) {
      create(to)
      return
    }
    for (const entry of readdirSync(from, { recursive: true, withFileTypes: true })) {
      const copy = resolve(to, relative(from, resolve(entry.parentPath, entry.name)))
      if (entry.isDirectory()) {
        createMissing(copy)
      } else {
        create(copy)
      }
    }
  }

  const open = (path: unknown, flags: unknown) => {
    const { creates, truncates, reads } = parseFlags(flags)
    if (truncates) {
      create(path)
      return
    }
    if (creates) {
      createMissing(path)
    }
    if (reads) {
      readPath([path])
    }
  }

  const write = ([path, , options]: unknown[]) => open(path, getOption(options, 'flag') ?? 'w')
  const copy = ([source, destination, mode]: unknown[]) => {
    readPath([source])
    if (typeof mode === 'number' && mode & constants.COPYFILE_EXCL) {
      createMissing(destination)
    } else {
      create(destination)
    }
  }

  const methods: Record<string, (args: unknown[]) => void> = {
    readFile: ([path, options]) => open(path, getOption(options, 'flag') ?? 'r'),
    open: ([path, flags]) => open(path, typeof flags === 'function' ? 'r' : (flags ?? 'r')),
    readdir: readDirectory,
    opendir: readDirectory,
    access: readStats,
    stat: readStats,
    lstat: readStats,
    writeFile: write,
    appendFile: ([path]) => createMissing(path),
    copyFile: copy,
    cp([source, destination, options]) {
      readTree(source)
      createMissing(destination)
      // otherwise some of the existing files are not replaced
      if (getOption(options, 'force') !== false && !getOption(options, 'filter')) {
        createCopies(source, destination)
      }
    },
    rename([source, destination]) {
      readTree(source)
      create(destination)
    },
    link([source, destination]) {
      readPath([source])
      createMissing(destination)
    },
    symlink: ([, path]) => createMissing(path),
    unlink: remove,
    rmdir: remove,
    mkdir: ([path]) => createMissing(path),
  }

  // without knowing what was read, any change can affect the test
  const onError = () => recorder.recordAnyFile()

  for (const name in methods) {
    observe(fs, name, methods[name], onError)
    observe(fs, `${name}Sync`, methods[name], onError)
    observe(fs.promises, name, methods[name], onError)
  }
  for (const [object, name] of [
    [fs, 'rm'],
    [fs, 'rmSync'],
    [fs.promises, 'rm'],
  ] as const) {
    const original: unknown = Reflect.get(object, name)
    if (typeof original === 'function') {
      const removeTree = function (this: unknown, ...args: unknown[]) {
        const callback = args.at(-1)
        if (typeof callback === 'function') {
          args[args.length - 1] = AsyncResource.bind(callback as () => void)
        }
        return removing.run(true, () => Reflect.apply(original, this, args))
      }
      Object.defineProperties(removeTree, Object.getOwnPropertyDescriptors(original))
      Reflect.set(object, name, removeTree)
      observe(object, name, remove, onError)
    }
  }
  observe(fs, 'openAsBlob', readPath, onError)
  observe(fs, 'exists', readStats, onError)
  observe(fs, 'existsSync', readStats, onError)
  observe(
    fs,
    'createReadStream',
    ([path, options]) => open(path, getOption(options, 'flags') ?? 'r'),
    onError,
  )
  observe(
    fs,
    'createWriteStream',
    ([path, options]) => open(path, getOption(options, 'flags') ?? 'w'),
    onError,
  )
  observe(fs, 'mkdtemp', undefined, onError, create)
  observe(fs, 'mkdtempSync', undefined, onError, create)
  observe(fs.promises, 'mkdtemp', undefined, onError, create)

  syncBuiltinESMExports()
}

function toFile(path: unknown): string | undefined {
  if (typeof path === 'string') {
    return resolve(path)
  }
  if (path instanceof Uint8Array) {
    return resolve(Buffer.from(path).toString())
  }
  // not `instanceof`, because DOM environments replace the global `URL`
  if (typeof path === 'object' && path && 'href' in path && typeof path.href === 'string') {
    return path.href.startsWith('file:') ? resolve(fileURLToPath(path.href)) : undefined
  }
}

// an invalid path throws even with `throwIfNoEntry`
function getStats(file: string) {
  try {
    return statSync(file, { throwIfNoEntry: false })
  } catch {}
}

function getOption(options: unknown, name: string): unknown {
  return typeof options === 'object' && options ? Reflect.get(options, name) : undefined
}

function parseFlags(flags: unknown) {
  if (typeof flags === 'number') {
    const mode = flags & (constants.O_RDONLY | constants.O_WRONLY | constants.O_RDWR)
    return {
      creates: (flags & constants.O_CREAT) !== 0,
      truncates: (flags & constants.O_TRUNC) !== 0 && (flags & constants.O_EXCL) === 0,
      reads: mode !== constants.O_WRONLY,
    }
  }
  const value = String(flags)
  return {
    creates: value.includes('a') || value.includes('x'),
    truncates: value.includes('w') && !value.includes('x'),
    reads: value.includes('r') || value.includes('+'),
  }
}
