import type {
  Options as TestingLibraryOptions,
  UserEvent as TestingLibraryUserEvent,
} from '@testing-library/user-event'
import type { BrowserTraceEntryStatus } from '@vitest/utils/trace'
import type { RunnerTask } from 'vitest'
import type {
  BrowserLocators,
  BrowserPage,
  Locator,
  LocatorSelectors,
  MarkOptions,
  SerializedLocator,
  UserEvent,
  UserEventPointerInput,
  UserEventPointerInputNormalized,
} from 'vitest/browser'
import type { StringifyOptions } from 'vitest/internal/browser'
import type { IframeViewportEvent } from '../client'
import type { BrowserRunnerState } from '../utils'
import type { Locator as LocatorAPI } from './locators'
import { vi } from 'vitest'
import { __INTERNAL, stringify } from 'vitest/internal/browser'
import { limitFileName } from '../../../../utils/src/helpers'
import { ensureAwaited, getBrowserState, getWorkerState } from '../utils'
import { advanceFakeTimersWhilePending, ScreenshotAction } from './action'
import {
  getIframeOffset,
  getIframeScale,
  isLocator,
  resolveUserEventWheelOptions,
  serializeElement,
} from './tester-utils'
import { createBrowserTraceRangeId, recordBrowserTraceEntry } from './trace'

// this file should not import anything directly, only types and utils

type PointerState = Pick<UserEventPointerInputNormalized[number], 'coords' | 'target'>

// @ts-expect-error not typed global
const provider = __vitest_browser_runner__.provider
const sessionId = getBrowserState().sessionId
const channel = new BroadcastChannel(`vitest:${sessionId}`)

function triggerCommand<T>(command: string, args: any[], error?: Error) {
  return getBrowserState().commands.triggerCommand<T>(command, args, error)
}

export function createUserEvent(
  __tl_user_event_base__?: TestingLibraryUserEvent,
  options?: TestingLibraryOptions,
): UserEvent {
  if (__tl_user_event_base__) {
    return createPreviewUserEvent(__tl_user_event_base__, options ?? {})
  }

  const keyboard = {
    unreleased: [] as string[],
  }
  const pointerState: PointerState = {
    coords: undefined,
    target: undefined,
  }

  // https://playwright.dev/docs/api/class-keyboard
  // https://webdriver.io/docs/api/browser/keys/
  const modifier =
    provider === 'playwright' ? 'ControlOrMeta' : provider === 'webdriverio' ? 'Ctrl' : 'Control'

  const userEvent: UserEvent = {
    setup() {
      return createUserEvent()
    },
    cleanup() {
      // avoid cleanup rpc call if there is nothing to cleanup
      if (!keyboard.unreleased.length) {
        return Promise.resolve()
      }
      return ensureAwaited(async (error) => {
        await triggerCommand('__vitest_cleanup', [keyboard], error)
        keyboard.unreleased = []
      })
    },
    click(element, options) {
      return convertToLocator(element).click(options)
    },
    dblClick(element, options) {
      return convertToLocator(element).dblClick(options)
    },
    tripleClick(element, options) {
      return convertToLocator(element).tripleClick(options)
    },
    wheel(elementOrOptions, options) {
      return convertToLocator(elementOrOptions).wheel(options)
    },
    pointer(input) {
      return ensureAwaited<void>(async () => {
        type SerializedInput = UserEventPointerInputNormalized[number] extends infer PIN
          ? { [K in keyof PIN]: K extends 'target' ? SerializedLocator : PIN[K] }
          : never

        const scale = getIframeScale()
        const offset = getIframeOffset()
        const inputArray = (Array.isArray(input) ? input : [input]) as Extract<
          UserEventPointerInput,
          readonly any[]
        >
        const serializedInputArray = await Promise.all(
          inputArray.map<Promise<SerializedInput>>(async (input) => {
            if (typeof input === 'string') {
              return {
                keys: input,
              }
            }

            return {
              ...input,
              target: input.target && (await serializeElement(input.target)),
              coords: input.coords && {
                x: input.coords.x ? input.coords.x * scale + (input.target ? 0 : offset.x) : 0,
                y: input.coords.y ? input.coords.y * scale + (input.target ? 0 : offset.y) : 0,
              },
            }
          }),
        )

        const { coords, target, unreleased } = await advanceFakeTimersWhilePending(
          triggerCommand<
            PointerState & {
              unreleased: string[]
            }
          >('__vitest_pointer', [
            serializedInputArray,
            { ...pointerState, unreleased: keyboard.unreleased },
          ]),
        )

        pointerState.target = target
        pointerState.coords = coords
        keyboard.unreleased = unreleased
      })
    },
    selectOptions(element, value, options) {
      return convertToLocator(element).selectOptions(value, options)
    },
    clear(element, options) {
      return convertToLocator(element).clear(options)
    },
    hover(element, options) {
      return convertToLocator(element).hover(options)
    },
    unhover(element, options) {
      return convertToLocator(element).unhover(options)
    },
    upload(element, files: string | string[] | File | File[], options) {
      return convertToLocator(element).upload(files, options)
    },

    // non userEvent events, but still useful
    fill(element, text, options) {
      return convertToLocator(element).fill(text, options)
    },
    dragAndDrop(source, target, options) {
      const sourceLocator = convertToLocator(source)
      const targetLocator = convertToLocator(target)
      return sourceLocator.dropTo(targetLocator, options)
    },

    // testing-library user-event
    type(element, text, options) {
      return ensureAwaited(async (error) => {
        const serializedElement = await serializeElement(element, options)
        const { unreleased } = await advanceFakeTimersWhilePending(
          triggerCommand<{ unreleased: string[] }>(
            '__vitest_type',
            [serializedElement, text, { ...options, unreleased: keyboard.unreleased }],
            error,
          ),
        )
        keyboard.unreleased = unreleased
      })
    },
    tab(options = {}) {
      return ensureAwaited((error) => triggerCommand('__vitest_tab', [options], error))
    },
    keyboard(text) {
      return ensureAwaited(async (error) => {
        const { unreleased } = await triggerCommand<{ unreleased: string[] }>(
          '__vitest_keyboard',
          [text, keyboard],
          error,
        )
        keyboard.unreleased = unreleased
      })
    },
    copy() {
      return userEvent.keyboard(`{${modifier}>}{c}{/${modifier}}`)
    },
    cut() {
      return userEvent.keyboard(`{${modifier}>}{x}{/${modifier}}`)
    },
    paste() {
      return userEvent.keyboard(`{${modifier}>}{v}{/${modifier}}`)
    },
  }
  return userEvent
}

function createPreviewUserEvent(
  userEventBase: TestingLibraryUserEvent,
  options?: TestingLibraryOptions,
): UserEvent {
  let userEvent = userEventBase.setup({
    advanceTimers: (delay) => vi.advanceTimersByTimeAsync(delay),
    ...options,
  })
  let clipboardData: DataTransfer | undefined

  function toElement(element: Element | Locator) {
    return element instanceof Element ? element : element.element()
  }

  const vitestUserEvent: UserEvent = {
    setup(options?: any) {
      return createPreviewUserEvent(userEventBase, options)
    },
    async cleanup() {
      userEvent = userEventBase.setup({
        advanceTimers: (delay) => vi.advanceTimersByTimeAsync(delay),
        ...options,
      })
    },
    async click(element) {
      await userEvent.click(toElement(element))
    },
    async dblClick(element) {
      await userEvent.dblClick(toElement(element))
    },
    async tripleClick(element) {
      await userEvent.tripleClick(toElement(element))
    },
    async selectOptions(element, value) {
      const options = (Array.isArray(value) ? value : [value]).map((option) => {
        if (typeof option !== 'string') {
          return toElement(option)
        }
        return option
      })
      await userEvent.selectOptions(toElement(element), options as string[] | HTMLElement[])
    },
    async clear(element) {
      await userEvent.clear(toElement(element))
    },
    async hover(element: Element | Locator) {
      await userEvent.hover(toElement(element))
    },
    async unhover(element: Element | Locator) {
      await userEvent.unhover(toElement(element))
    },
    async upload(element, files: string | string[] | File | File[]) {
      const uploadPromise = (Array.isArray(files) ? files : [files]).map(async (file) => {
        if (typeof file !== 'string') {
          return file
        }

        const {
          content: base64,
          basename,
          mime,
        } = await triggerCommand<{
          content: string
          basename: string
          mime: string
        }>('__vitest_fileInfo', [file, 'base64'])

        const fileInstance = fetch(`data:${mime};base64,${base64}`)
          .then((r) => r.blob())
          .then((blob) => new File([blob], basename, { type: mime }))
        return fileInstance
      })
      const uploadFiles = await Promise.all(uploadPromise)
      return userEvent.upload(toElement(element) as HTMLElement, uploadFiles)
    },

    async fill(element, text) {
      await userEvent.clear(toElement(element))
      return userEvent.type(toElement(element), text)
    },
    async dragAndDrop() {
      throw new Error(`The "preview" provider doesn't support 'userEvent.dragAndDrop'`)
    },

    async type(element, text, options) {
      await userEvent.type(toElement(element), text, options)
    },
    async tab(options) {
      await userEvent.tab(options)
    },
    async keyboard(text: string) {
      await userEvent.keyboard(text)
    },

    async copy() {
      clipboardData = await userEvent.copy()
    },
    async cut() {
      clipboardData = await userEvent.cut()
    },
    async paste() {
      await userEvent.paste(clipboardData)
    },
    async wheel(element, options) {
      const resolvedElement = isLocator(element) ? element.element() : element
      const resolvedOptions = resolveUserEventWheelOptions(options)

      const rect = resolvedElement.getBoundingClientRect()

      const centerX = rect.left + rect.width / 2
      const centerY = rect.top + rect.height / 2

      const wheelEvent = new WheelEvent('wheel', {
        clientX: centerX,
        clientY: centerY,
        deltaY: resolvedOptions.delta.y ?? 0,
        deltaX: resolvedOptions.delta.x ?? 0,
        deltaMode: 0,
        bubbles: true,
        cancelable: true,
      })

      const times = options.times ?? 1

      for (let count = 0; count < times; count += 1) {
        resolvedElement.dispatchEvent(wheelEvent)
      }
    },
    async pointer(input) {
      type SerializedInput = UserEventPointerInputNormalized[number] extends infer PIN
        ? { [K in keyof PIN]: K extends 'target' ? Element : PIN[K] }
        : never

      const inputArray = (Array.isArray(input) ? input : [input]) as Extract<
        UserEventPointerInput,
        readonly any[]
      >
      const normalizedInput = inputArray.map<SerializedInput>((input) => {
        if (typeof input === 'string') {
          return { keys: input } satisfies SerializedInput
        }

        const target = input.target

        return {
          ...input,
          get target() {
            const value = isLocator(target) ? target.element() : target

            Reflect.defineProperty(this, 'target', {
              enumerable: true,
              configurable: true,
              writable: true,
              value,
            })

            return value
          },
          coords: input.coords && { x: input.coords.x ?? 0, y: input.coords.y ?? 0 },
        }
      })

      await userEvent.pointer(normalizedInput)
    },
  }

  for (const [name, fn] of Object.entries(vitestUserEvent)) {
    if (name !== 'setup') {
      ;(vitestUserEvent as any)[name] = function (this: any, ...args: any[]) {
        return ensureAwaited(() => fn.apply(this, args))
      }
    }
  }

  return vitestUserEvent
}

export function cdp(): BrowserRunnerState['cdp'] {
  return getBrowserState().cdp!
}

const screenshotIds: Record<string, Record<string, string>> = {}
export const page: BrowserPage = {
  viewport(width, height) {
    const id = getBrowserState().iframeId!
    const sourceError = new Error('STACK_TRACE_ERROR')
    channel.postMessage({
      event: 'viewport',
      width,
      height,
      iframeId: id,
    } satisfies IframeViewportEvent)
    return new Promise((resolve, reject) => {
      channel.addEventListener('message', function handler(e) {
        if (e.data.event === 'viewport:done' && e.data.iframeId === id) {
          channel.removeEventListener('message', handler)
          resolve()
        }
        if (e.data.event === 'viewport:fail' && e.data.iframeId === id) {
          channel.removeEventListener('message', handler)
          const error = new Error(e.data.error)
          error.stack = sourceError.stack?.replace(sourceError.message, error.message)
          reject(error)
        }
      })
    })
  },
  screenshot(options = {}) {
    const currentTest = getWorkerState().current
    if (!currentTest) {
      throw new Error('Cannot take a screenshot outside of a test.')
    }

    if (currentTest.concurrent) {
      throw new Error(
        'Cannot take a screenshot in a concurrent test because ' +
          "concurrent tests run at the same time in the same iframe and affect each other's environment. " +
          'Use a non-concurrent test to take a screenshot.',
      )
    }

    const repeatCount = currentTest.result?.repeatCount ?? 0
    const taskName = getTaskFullName(currentTest)
    const number = screenshotIds[repeatCount]?.[taskName] ?? 1

    screenshotIds[repeatCount] ??= {}
    screenshotIds[repeatCount][taskName] = number + 1

    const name =
      options.path || limitFileName(taskName.replace(/[^a-z0-9]/gi, '-'), `-${number}.png`)

    return new ScreenshotAction(name, options, async () => {
      const [element, ...mask] = await Promise.all([
        options.element ? serializeElement(options.element, options) : undefined,
        ...('mask' in options
          ? (options.mask as Array<Element | Locator>).map((el) => serializeElement(el, options))
          : []),
      ])
      return 'mask' in options ? { element, mask } : { element }
    }) as any /** TODO */
  },
  mark<T>(
    name: string,
    bodyOrOptions?: MarkOptions | (() => T | Promise<T>),
    options?: MarkOptions,
  ): any {
    const currentTest = getWorkerState().current
    const hasActiveTrace = !!currentTest && getBrowserState().activeTraceTaskIds.has(currentTest.id)
    const hasActiveTraceView =
      !!currentTest && getBrowserState().browserTraceAttempts.has(currentTest.id)

    if (typeof bodyOrOptions === 'function') {
      return ensureAwaited(async (error) => {
        let status: BrowserTraceEntryStatus = 'pass'
        const traceRangeId = hasActiveTraceView ? createBrowserTraceRangeId() : undefined
        if (hasActiveTrace) {
          await triggerCommand(
            '__vitest_groupTraceStart',
            [
              {
                name,
                stack: options?.stack ?? error?.stack,
              },
            ],
            error,
          )
        }
        if (hasActiveTraceView) {
          await recordBrowserTraceEntry(currentTest, {
            name,
            kind: 'mark',
            range: { id: traceRangeId!, phase: 'start' },
            stack: options?.stack ?? error?.stack,
          })
        }
        try {
          return await bodyOrOptions()
        } catch (err) {
          status = 'fail'
          throw err
        } finally {
          if (hasActiveTraceView) {
            await recordBrowserTraceEntry(currentTest, {
              name,
              kind: options?.kind ?? 'mark',
              range: { id: traceRangeId!, phase: 'end' },
              status,
              stack: options?.stack ?? error?.stack,
            })
          }
          if (hasActiveTrace) {
            await triggerCommand('__vitest_groupTraceEnd', [], error)
          }
        }
      })
    }

    if (!hasActiveTrace && !hasActiveTraceView) {
      return Promise.resolve()
    }

    return ensureAwaited(async (error) => {
      if (hasActiveTraceView) {
        await recordBrowserTraceEntry(currentTest, {
          name,
          kind: bodyOrOptions?.kind ?? 'mark',
          stack: bodyOrOptions?.stack ?? error?.stack,
        })
      }
      if (!hasActiveTrace) {
        return Promise.resolve()
      }
      return triggerCommand(
        '__vitest_markTrace',
        [
          {
            name,
            stack: bodyOrOptions?.stack ?? error?.stack,
          },
        ],
        error,
      )
    })
  },
  getByRole() {
    throw new Error(`Method "getByRole" is not supported by the "${provider}" provider.`)
  },
  getByLabelText() {
    throw new Error(`Method "getByLabelText" is not supported by the "${provider}" provider.`)
  },
  getByTestId() {
    throw new Error(`Method "getByTestId" is not supported by the "${provider}" provider.`)
  },
  getByAltText() {
    throw new Error(`Method "getByAltText" is not supported by the "${provider}" provider.`)
  },
  getByPlaceholder() {
    throw new Error(`Method "getByPlaceholder" is not supported by the "${provider}" provider.`)
  },
  getByText() {
    throw new Error(`Method "getByText" is not supported by the "${provider}" provider.`)
  },
  getByTitle() {
    throw new Error(`Method "getByTitle" is not supported by the "${provider}" provider.`)
  },
  elementLocator() {
    throw new Error(`Method "elementLocator" is not supported by the "${provider}" provider.`)
  },
  frameLocator() {
    throw new Error(`Method "frameLocator" is not supported by the "${provider}" provider.`)
  },
  extend(methods) {
    for (const key in methods) {
      ;(page as any)[key] = (methods as any)[key].bind(page)
    }
    return page
  },
}

function convertToLocator(element: Element | Locator): Locator {
  if (element instanceof Element) {
    return page.elementLocator(element)
  }
  return element
}

function getTaskFullName(task: RunnerTask): string {
  return task.suite ? `${getTaskFullName(task.suite)} ${task.name}` : task.name
}

export const locators: BrowserLocators = {
  createElementLocators: getElementLocatorSelectors,
  extend(methods) {
    const Locator = __INTERNAL._createLocator('css=body').constructor as typeof LocatorAPI
    for (const method in methods) {
      __INTERNAL._extendedMethods.add(method)
      const cb = (methods as any)[method] as (...args: any[]) => string | Locator
      // @ts-expect-error types are hard to make work
      Locator.prototype[method] = function (...args: any[]) {
        const selectorOrLocator = cb.call(this, ...args)
        if (typeof selectorOrLocator === 'string') {
          return this.locator(selectorOrLocator)
        }
        return selectorOrLocator
      }
      page[method as 'getByRole'] = function (...args: any[]) {
        const selectorOrLocator = cb.call(this, ...args)
        if (typeof selectorOrLocator === 'string') {
          return __INTERNAL._createLocator(selectorOrLocator)
        }
        return selectorOrLocator
      }
    }
  },
}

function getElementLocatorSelectors(element: Element): LocatorSelectors {
  const locator = page.elementLocator(element)
  return {
    getByAltText: (altText, options) => locator.getByAltText(altText, options),
    getByLabelText: (labelText, options) => locator.getByLabelText(labelText, options),
    getByPlaceholder: (placeholderText, options) =>
      locator.getByPlaceholder(placeholderText, options),
    getByRole: (role, options) => locator.getByRole(role, options),
    getByTestId: (testId) => locator.getByTestId(testId),
    getByText: (text, options) => locator.getByText(text, options),
    getByTitle: (title, options) => locator.getByTitle(title, options),
    ...Array.from(__INTERNAL._extendedMethods).reduce((methods, method) => {
      methods[method] = (...args: any[]) => (locator as any)[method](...args)
      return methods
    }, {} as any),
  }
}

type PrettyDOMOptions = Omit<StringifyOptions, 'maxLength'>

let defaultOptions: StringifyOptions | undefined

function debug(
  el?: Element | Locator | null | (Element | Locator)[],
  maxLength?: number,
  options?: PrettyDOMOptions,
): void {
  if (Array.isArray(el)) {
    // oxlint-disable-next-line no-console
    el.forEach((e) => console.log(prettyDOM(e, maxLength, options)))
  } else {
    // oxlint-disable-next-line no-console
    console.log(prettyDOM(el, maxLength, options))
  }
}

function prettyDOM(
  dom?: Element | Locator | undefined | null,
  maxLength: number = Number(
    defaultOptions?.maxLength ?? import.meta.env.DEBUG_PRINT_LIMIT ?? 7000,
  ),
  prettyFormatOptions: PrettyDOMOptions = {},
): string {
  if (maxLength === 0) {
    return ''
  }

  if (!dom) {
    dom = document.body
  }

  if ('element' in dom && 'all' in dom) {
    dom = dom.element()
  }

  const type = typeof dom
  if (type !== 'object' || !dom.outerHTML) {
    const typeName = type === 'object' ? dom.constructor.name : type
    throw new TypeError(`Expecting a valid DOM element, but got ${typeName}.`)
  }

  const pretty = stringify(dom, Number.POSITIVE_INFINITY, {
    maxLength,
    highlight: true,
    ...defaultOptions,
    ...prettyFormatOptions,
  })
  return dom.outerHTML.length > maxLength ? `${pretty.slice(0, maxLength)}...` : pretty
}

function getElementError(selector: string | Locator, container: Element): Error {
  const locator =
    typeof selector === 'string'
      ? __INTERNAL._asLocator('javascript', selector)
      : selector.asLocator()
  const formatted = formatDOM(container)
  const error = new Error(`Cannot find element with locator: ${locator}\n\n${formatted}`)
  error.name = 'VitestBrowserElementError'
  return error
}

function formatDOM(container: Element): string {
  const format = getBrowserState().config.browser.locators.errorFormat
  if (format === 'aria') {
    return `ARIA tree:\n${formatAriaTree(container)}`
  }
  if (format === 'all') {
    return `ARIA tree:\n${formatAriaTree(container)}\n\nHTML:\n${prettyDOM(container)}`
  }
  return prettyDOM(container)
}

function formatAriaTree(container: Element): string {
  const { generateAriaTree, renderAriaTree } = getBrowserState().aria
  return renderAriaTree(generateAriaTree(container))
}

function configurePrettyDOM(options: StringifyOptions) {
  defaultOptions = options
}

export const utils = {
  getElementError,
  prettyDOM,
  debug,
  getElementLocatorSelectors,
  configurePrettyDOM,
  get aria() {
    return getBrowserState().aria
  },
}
