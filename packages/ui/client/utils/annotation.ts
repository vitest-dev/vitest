import type { TestAnnotation, TestAttachment } from 'vitest'

export type ImageAnnotation = TestAnnotation & { attachment: TestAttachment }

export function isImageAnnotation(annotation: TestAnnotation): annotation is ImageAnnotation {
  return annotation.attachment?.contentType?.startsWith('image/') === true
}

export function getAnnotationAppearance(type: string) {
  switch (type) {
    case 'notice':
      return { icon: 'i-carbon:information', color: 'text-$blue' }
    case 'warning':
      return { icon: 'i-carbon:warning-alt', color: 'text-warn' }
    case 'error':
      return { icon: 'i-carbon:close-outline', color: 'text-fail' }
    case 'traces':
      return { icon: 'i-carbon:timeline', color: 'text-skip' }
    default:
      return { icon: 'i-carbon:tag', color: 'text-$accent' }
  }
}
