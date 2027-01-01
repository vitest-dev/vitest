type Callable = (this: unknown, ...args: unknown[]) => unknown

/**
 * Calls `before` with the arguments of every call of the method, without affecting the call.
 * `after` receives the result, also when the method is asynchronous.
 */
export function observe(
  object: object,
  name: string,
  before: ((args: unknown[]) => void) | undefined,
  onError: () => void,
  after?: (result: unknown) => void,
): void {
  const original: unknown = Reflect.get(object, name)
  if (typeof original !== 'function') {
    return
  }
  const attempt = <T>(fn: ((value: T) => void) | undefined, value: T) => {
    try {
      fn?.(value)
    } catch {
      onError()
    }
  }
  const observed: Callable = function (...args) {
    attempt(before, args)
    if (!after) {
      return Reflect.apply(original, this, args)
    }
    const callback = args.at(-1)
    if (typeof callback === 'function') {
      args[args.length - 1] = function (this: unknown, error: unknown, result: unknown) {
        if (!error) {
          attempt(after, result)
        }
        return Reflect.apply(callback, this, [error, result])
      }
    }
    const result: unknown = Reflect.apply(original, this, args)
    if (result instanceof Promise) {
      return result.then((value) => {
        attempt(after, value)
        return value
      })
    }
    if (result !== undefined) {
      attempt(after, result)
    }
    return result
  }
  // keeps `util.promisify.custom` and properties like `realpath.native`
  Object.defineProperties(observed, Object.getOwnPropertyDescriptors(original))
  Reflect.set(object, name, observed)
}

export function isInside(directory: string, file: string): boolean {
  return (
    file === directory || file.startsWith(directory.endsWith('/') ? directory : `${directory}/`)
  )
}
