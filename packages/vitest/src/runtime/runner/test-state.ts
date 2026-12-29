import type { RandomSource } from '@vitest/utils/random-source'
import type { Suite, Task, TaskPopulated, Test, TestTryOptions } from './types'

export interface CurrentContext {
  task: Test | Suite | undefined
  // the attempt of `task` that runs this code
  attempt?: TestTryOptions
  // the random values of a file or worker fixture
  fixtureRandom?: FixtureRandom
  // hooks of a single task that run at the same time
  parallelHooks?: boolean
}

export interface FixtureRandom {
  getKey: (seed: string) => string
  source?: RandomSource
}

export interface CurrentContextStore {
  run: <T>(context: CurrentContext, fn: () => T) => T
  getStore: () => CurrentContext | undefined
}

let _test: Test | undefined
// vm pools evaluate this module twice, for the worker and for the test file;
// both copies install the store the worker creates in current-context.ts
let store: CurrentContextStore = {
  run: (_context, fn) => fn(),
  getStore: () => undefined,
}
let tracksTask = false

export function setCurrentContextStore(value: CurrentContextStore): void {
  store = value
  tracksTask = true
}

export function runInCurrentContext<T>(context: CurrentContext, fn: () => T): T {
  return store.run(context, fn)
}

// false on Node.js 22 and in browser mode
export function tracksCurrentTask(): boolean {
  return tracksTask
}

export function getCurrentContext(): CurrentContext | undefined {
  return store.getStore()
}

export function setCurrentTest<T extends Test>(test: T | undefined): void {
  _test = test
}

export function getCurrentTest<T extends Test | undefined>(): T {
  const context = store.getStore()
  if (context) {
    return (context.task?.type === 'test' ? context.task : undefined) as T
  }
  return _test as T
}

export function getCurrentTask(): Test | Suite | undefined {
  return store.getStore()?.task
}

const tests = new Set<Test>()
export function addRunningTest(test: Test): () => void {
  tests.add(test)
  return () => {
    tests.delete(test)
  }
}

export function getRunningTests(): ReadonlySet<Test> {
  return tests
}

export function isCurrentTestDefinite(): boolean {
  // with no context, the one running test is only a guess, so code outside it,
  // such as a sibling suite's hooks or leftover work of an ended test, still reports it
  return store.getStore() !== undefined || tests.size <= 1
}

// the search runs that only check a smaller input report no logs, annotations or artifacts
const shrinkSearchRuns = new WeakSet<Task | TaskPopulated>()
let lastShrinkSearchRun: Test | undefined
export function setShrinkSearchRun(test: Test, active: boolean): void {
  if (active) {
    shrinkSearchRuns.add(test)
    lastShrinkSearchRun = test
  } else {
    shrinkSearchRuns.delete(test)
  }
}

export function isShrinkSearchRun(task: Task | TaskPopulated | undefined): boolean {
  return !!task && shrinkSearchRuns.has(task)
}

// a hidden run can throw an error after it ends, also while the next tests run
export function getLastShrinkSearchRun(filepath: string | undefined): Test | undefined {
  return lastShrinkSearchRun?.file.filepath === filepath ? lastShrinkSearchRun : undefined
}
