import type { ScreenshotComparatorRegistry } from '../../../../../context'
import type { Comparator, CustomComparatorsRegistry } from '../types'
import type { Screenshot } from '../utils'
import { pixelmatch } from './pixelmatch'

const comparators: {
  [ComparatorName in keyof ScreenshotComparatorRegistry]: Comparator<
    ScreenshotComparatorRegistry[ComparatorName]
  >
} = {
  pixelmatch,
}

export function getComparator<ComparatorName extends keyof ScreenshotComparatorRegistry>(
  comparator: ComparatorName,
  customComparators?: CustomComparatorsRegistry['comparators'],
): ScreenshotComparator<ScreenshotComparatorRegistry[ComparatorName]> {
  if (comparator in comparators) {
    return wrapComparator(comparators[comparator], comparator === 'pixelmatch')
  }

  if (customComparators && comparator in customComparators) {
    return wrapComparator(customComparators[comparator], false)
  }

  throw new Error(`Unrecognized comparator ${comparator}`)
}

type ScreenshotComparator<Options extends Record<string, unknown>> = (
  reference: Screenshot,
  actual: Screenshot,
  options: Parameters<Comparator<Options>>[2],
) => Promise<Awaited<ReturnType<Comparator<Options>>> & { byteIdentical: boolean | null }>

function wrapComparator<Options extends Record<string, unknown>>(
  comparator: Comparator<Options>,
  supportsByteEquality: boolean,
): ScreenshotComparator<Options> {
  return async (reference, actual, options) => {
    const byteIdentical = supportsByteEquality ? reference.encoded.equals(actual.encoded) : null

    if (byteIdentical) {
      return { pass: true, diff: null, message: null, byteIdentical: true }
    }

    const [referenceImage, actualImage] = await Promise.all([reference.decoded, actual.decoded])
    const { pass, diff, message } = await comparator(referenceImage, actualImage, options)

    return {
      pass,
      diff,
      message,
      byteIdentical,
    }
  }
}

export type AnyComparator = ScreenshotComparator<
  ScreenshotComparatorRegistry[keyof ScreenshotComparatorRegistry]
>
