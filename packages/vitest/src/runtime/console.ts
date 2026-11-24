import type { WorkerGlobalState } from '../types/worker'
import { Console } from 'node:console'
import { relative } from 'node:path'
import { Writable } from 'node:stream'
import { getSafeTimers } from '@vitest/utils/timers'
import c from 'tinyrainbow'
import { getCurrentTask, isShrinkSearchRun } from './runner/test-state'
import { EnvironmentTeardownError, getWorkerState } from './utils'

const RealDate = globalThis.Date

const UNKNOWN_TEST_ID = '__vitest__unknown_test__'

function getTaskIdByStack(root: string) {
  const stack = new Error('STACK_TRACE_ERROR').stack?.split('\n')

  if (!stack) {
    return UNKNOWN_TEST_ID
  }

  const index = stack.findIndex((line) => line.includes('at Console.value'))
  const line = index === -1 ? null : stack[index + 2]

  if (!line) {
    return UNKNOWN_TEST_ID
  }

  const filepath = line.match(/at\s(.*)\s?/)?.[1]

  if (filepath) {
    return relative(root, filepath)
  }

  return UNKNOWN_TEST_ID
}

export function createCustomConsole(defaultState?: WorkerGlobalState): Console {
  const stdoutBuffer = new Map<string, any[]>()
  const stderrBuffer = new Map<string, any[]>()
  const timers = new Map<
    string,
    {
      taskId: string
      attempt?: { retryIndex: number; repeatIndex: number }
      stdoutTime: number
      stderrTime: number
      cancel?: () => void
    }
  >()

  const { queueMicrotask } = getSafeTimers()

  function queueCancelableMicrotask(callback: () => void) {
    let canceled = false
    queueMicrotask(() => {
      if (!canceled) {
        callback()
      }
    })
    return () => {
      canceled = true
    }
  }

  const state = () => defaultState || getWorkerState()

  function getLogTarget() {
    const s = state()
    const task = getCurrentTask() ?? s.current
    const taskId = task?.id || getTaskIdByStack(s.config.root)
    const attempt = task?.type === 'test' ? s.getCurrentAttempt?.(task) : undefined
    const key = attempt ? `${taskId}:${attempt.repeatIndex}:${attempt.retryIndex}` : taskId
    return { key, taskId, attempt, task }
  }

  // group sync console.log calls with micro task
  function schedule(key: string) {
    const timer = timers.get(key)!
    const { stdoutTime, stderrTime } = timer
    timer.cancel?.()
    timer.cancel = queueCancelableMicrotask(() => {
      if (stderrTime < stdoutTime) {
        sendStderr(key)
        sendStdout(key)
      } else {
        sendStdout(key)
        sendStderr(key)
      }
    })
  }
  function sendStdout(key: string) {
    sendBuffer('stdout', key)
  }

  function sendStderr(key: string) {
    sendBuffer('stderr', key)
  }

  function sendBuffer(type: 'stdout' | 'stderr', key: string) {
    const buffers = type === 'stdout' ? stdoutBuffer : stderrBuffer
    const buffer = buffers.get(key)
    if (!buffer) {
      return
    }
    if (state().config.printConsoleTrace) {
      buffer.forEach(([buffer, origin]) => {
        sendLog(type, key, String(buffer), buffer.length, origin)
      })
    } else {
      const content = buffer.map((i) => String(i[0])).join('')
      sendLog(type, key, content, buffer.length)
    }
    const timer = timers.get(key)!
    buffers.delete(key)
    if (type === 'stderr') {
      timer.stderrTime = 0
    } else {
      timer.stdoutTime = 0
    }
  }

  function sendLog(
    type: 'stderr' | 'stdout',
    key: string,
    content: string,
    size: number,
    origin?: string,
  ) {
    const timer = timers.get(key)!
    const time = type === 'stderr' ? timer.stderrTime : timer.stdoutTime
    state()
      .rpc.onUserConsoleLog({
        type,
        content: content || '<empty line>',
        taskId: timer.taskId,
        time: time || RealDate.now(),
        size,
        origin,
        ...timer.attempt,
      })
      .catch((error) => {
        // the log is already sent, the worker only closed before the reporter answered
        if (!(error instanceof EnvironmentTeardownError)) {
          throw error
        }
      })
  }

  const stdout = new Writable({
    write(data, encoding, callback) {
      const { key, taskId, attempt, task } = getLogTarget()
      if (isShrinkSearchRun(task)) {
        callback()
        return
      }
      let timer = timers.get(key)
      if (timer) {
        timer.stdoutTime = timer.stdoutTime || RealDate.now()
      } else {
        timer = {
          taskId,
          attempt,
          stdoutTime: RealDate.now(),
          stderrTime: 0,
        }
        timers.set(key, timer)
      }
      let buffer = stdoutBuffer.get(key)
      if (!buffer) {
        buffer = []
        stdoutBuffer.set(key, buffer)
      }
      if (state().config.printConsoleTrace) {
        const limit = Error.stackTraceLimit
        Error.stackTraceLimit = limit + 6
        const stack = new Error('STACK_TRACE').stack
        const trace = stack?.split('\n').slice(7).join('\n')
        Error.stackTraceLimit = limit
        buffer.push([data, trace])
      } else {
        buffer.push([data, undefined])
      }
      schedule(key)
      callback()
    },
  })
  const stderr = new Writable({
    write(data, encoding, callback) {
      const { key, taskId, attempt, task } = getLogTarget()
      if (isShrinkSearchRun(task)) {
        callback()
        return
      }
      let timer = timers.get(key)
      if (timer) {
        timer.stderrTime = timer.stderrTime || RealDate.now()
      } else {
        timer = {
          taskId,
          attempt,
          stderrTime: RealDate.now(),
          stdoutTime: 0,
        }
        timers.set(key, timer)
      }
      let buffer = stderrBuffer.get(key)
      if (!buffer) {
        buffer = []
        stderrBuffer.set(key, buffer)
      }
      if (state().config.printConsoleTrace) {
        const limit = Error.stackTraceLimit
        Error.stackTraceLimit = limit + 6
        const stack = new Error('STACK_TRACE').stack?.split('\n')
        Error.stackTraceLimit = limit
        const isTrace = stack?.some((line) => line.includes('at Console.trace'))
        if (isTrace) {
          buffer.push([data, undefined])
        } else {
          const trace = stack?.slice(7).join('\n')
          Error.stackTraceLimit = limit
          buffer.push([data, trace])
        }
      } else {
        buffer.push([data, undefined])
      }
      schedule(key)
      callback()
    },
  })
  return new Console({
    stdout,
    stderr,
    colorMode: c.isColorSupported,
    groupIndentation: 2,
  })
}
