import type { Assertion, ExpectStatic, MatcherState } from '@vitest/expect'
import type { TaskPopulated, Test } from '../../runtime/runner/types'
import {
  addCustomEqualityTesters,
  ASYMMETRIC_MATCHERS_OBJECT,
  chai,
  customMatchers,
  EXPECT_STATE_TARGET,
  getOwnState,
  getState,
  GLOBAL_EXPECT,
  setOwnState,
  setState,
} from '@vitest/expect'
import { recordSometimes } from '../../runtime/runner/sometimes'
import { getCurrentTest } from '../../runtime/runner/test-state'
import { getWorkerState } from '../../runtime/utils'
import { benchMatchers } from './bench'
import { createExpectPoll } from './poll'
import './setup'

export function createExpect(test?: Test | TaskPopulated): ExpectStatic {
  const expect = ((value: any, message?: string): Assertion => {
    const { assertionCalls } = expect.getState()
    expect.setState({ assertionCalls: assertionCalls + 1 })
    const assert = chai.expect(value, message) as unknown as Assertion
    const _test = test || getCurrentTest()
    if (_test) {
      // @ts-expect-error internal
      return assert.withTest(_test) as Assertion
    } else {
      return assert
    }
  }) as ExpectStatic
  Object.assign(expect, chai.expect)
  Object.assign(expect, (globalThis as any)[ASYMMETRIC_MATCHERS_OBJECT])

  expect.getState = () => getState<MatcherState>(expect)
  expect.setState = (state) => setState(state as Partial<MatcherState>, expect)

  // @ts-expect-error global is not typed
  const globalState = getOwnState(globalThis[GLOBAL_EXPECT]) || {}

  setOwnState<MatcherState>(
    {
      // this should also add "snapshotState" that is added conditionally
      ...globalState,
      assertionCalls: 0,
      isExpectingAssertions: false,
      isExpectingAssertionsError: null,
      expectedAssertionsNumber: null,
      expectedAssertionsNumberErrorGen: null,
      get testPath() {
        return getWorkerState().filepath
      },
      currentTestName: test ? (test.fullTestName ?? '') : globalState.currentTestName,
    },
    expect,
  )

  expect.assert = chai.assert
  // @ts-expect-error untyped
  expect.extend = (matchers) => chai.expect.extend(expect, matchers)
  expect.addEqualityTesters = (customTesters) => addCustomEqualityTesters(customTesters)

  expect.soft = (...args) => {
    // @ts-expect-error private soft access
    return expect(...args).withContext({ soft: true }) as Assertion
  }

  expect.poll = createExpectPoll(expect, !!test)

  // @ts-expect-error global is not typed
  const globalExpectInstance = globalThis[GLOBAL_EXPECT]
  if (globalExpectInstance && typeof globalExpectInstance.element === 'function') {
    Object.assign(expect, {
      element: globalExpectInstance.element.bind(expect),
    })
  }

  expect.unreachable = (message?: string) => {
    chai.assert.fail(`expected${message ? ` "${message}" ` : ' '}not to be reached`)
  }

  expect.sometimes = (condition: boolean, label: string) => {
    if (typeof label !== 'string' || !label) {
      throw new TypeError(
        `expect.sometimes() expects a label that is a non-empty string, received ${label === '' ? 'an empty string' : typeof label}.`,
      )
    }
    const _test = test || getCurrentTest()
    if (_test) {
      recordSometimes(_test, condition, label)
    }
  }

  function assertions(expected: number) {
    const errorGen = () =>
      new Error(
        `expected number of assertions to be ${expected}, but got ${
          expect.getState().assertionCalls
        }`,
      )
    if (Error.captureStackTrace) {
      Error.captureStackTrace(errorGen(), assertions)
    }

    expect.setState({
      expectedAssertionsNumber: expected,
      expectedAssertionsNumberErrorGen: errorGen,
    })
  }

  function hasAssertions() {
    const error = new Error('expected any number of assertion, but got none')
    if (Error.captureStackTrace) {
      Error.captureStackTrace(error, hasAssertions)
    }

    expect.setState({
      isExpectingAssertions: true,
      isExpectingAssertionsError: error,
    })
  }

  chai.util.addMethod(expect, 'assertions', assertions)
  chai.util.addMethod(expect, 'hasAssertions', hasAssertions)

  return expect
}

const globalExpect: ExpectStatic = createExpect()
globalExpect.extend(customMatchers)
globalExpect.extend(benchMatchers)

Object.defineProperty(globalThis, GLOBAL_EXPECT, {
  value: globalExpect,
  writable: true,
  configurable: true,
})

Object.defineProperty(globalThis, EXPECT_STATE_TARGET, {
  // the global expect keeps its state on the current test's own expect
  value: (expect: ExpectStatic) =>
    expect === globalExpect ? getCurrentTest()?.context.expect : undefined,
  writable: true,
  configurable: true,
})

export const assert: Chai.Assert = chai.assert
export const should: () => Chai.Should = chai.should
export { chai, globalExpect as expect }
