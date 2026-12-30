/**
 * Recorded instead of a path when any change can affect the test file.
 */
export const ANY_FILE = '*'

export interface DependencyRecorderOptions {
  /**
   * Converts a path or a URL to an absolute path.
   */
  resolvePath: (path: string | URL) => string
  /**
   * Knows which module is evaluated at the moment. Only needed when test files share modules.
   */
  moduleScope?: {
    getStore: () => string | undefined
    run: <T>(id: string, evaluate: () => T) => T
    exit: <T>(evaluate: () => T) => T
  }
}

/**
 * Collects the files that the current test file depends on, besides its modules.
 */
export class DependencyRecorder {
  public files: Set<string> = new Set()

  // read by the test files of this worker outside of module evaluation,
  // without isolation a later test file can use a cached result of these reads
  public workerFiles: Set<string> = new Set()

  // a module that several test files share is evaluated once, so its files belong to the module
  private moduleFiles = new Map<string, Set<string>>()
  private testFileListeners: (() => void)[] = []

  constructor(private options: DependencyRecorderOptions) {}

  record(path: string | URL): void {
    this.add(this.options.resolvePath(path))
  }

  /**
   * Records a file that was read by code that does not know about the recorder.
   */
  recordRead(file: string): void {
    this.add(file)
    if (this.options.moduleScope?.getStore() == null) {
      this.workerFiles.add(file)
    }
  }

  recordAnyFile(): void {
    this.recordRead(ANY_FILE)
  }

  startTestFile(): void {
    this.files.clear()
    this.testFileListeners.forEach((listener) => listener())
  }

  onTestFileStart(listener: () => void): void {
    this.testFileListeners.push(listener)
  }

  // the graph of an external module is unknown, so its reads belong to the worker
  evaluateExternalModule<T>(evaluate: () => T): T {
    const scope = this.options.moduleScope
    return scope ? scope.exit(evaluate) : evaluate()
  }

  evaluateModule<T>(id: string, evaluate: () => T): T {
    this.moduleFiles.delete(id)
    const scope = this.options.moduleScope
    return scope ? scope.run(id, evaluate) : evaluate()
  }

  getModuleFiles(id: string): Iterable<string> {
    return this.moduleFiles.get(id) ?? []
  }

  private add(file: string): void {
    this.files.add(file)
    const id = this.options.moduleScope?.getStore()
    if (id == null) {
      return
    }
    let files = this.moduleFiles.get(id)
    if (!files) {
      this.moduleFiles.set(id, (files = new Set()))
    }
    files.add(file)
  }
}
