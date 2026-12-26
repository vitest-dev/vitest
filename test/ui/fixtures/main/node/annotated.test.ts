import { test } from 'vitest'

test('annotated test', { meta: { locale: 'en-US' } }, async ({ annotate }) => {
  await annotate('hello world')
  await annotate('second annotation')
})

test('annotated typed test', async ({ annotate }) => {
  await annotate('Missing translation: greeting\nFalling back to English.', 'warning')
})

test('annotated file test', async ({ annotate }) => {
  await annotate('file annotation', {
    path: './example.txt'
  })
})

test('annotated image test', async ({ annotate }) => {
  await annotate('image annotation', {
    path: './cute-puppy.jpg'
  })
  await annotate('checking the icon')
  await annotate('icon preview', 'warning', {
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><circle cx="24" cy="24" r="20" fill="teal"/></svg>',
    bodyEncoding: 'utf-8',
  })
})

test('annotated with body base64', async ({ annotate }) => {
  await annotate('body base64 annotation', {
    contentType: 'text/markdown',
    body: btoa('Hello base64 **markdown**'),
  })
})

test('annotated with body utf-8', async ({ annotate }) => {
  await annotate('body utf-8 annotation', {
    contentType: 'text/markdown',
    body: 'Hello utf-8 **markdown**',
    bodyEncoding: 'utf-8',
  })
})

declare module 'vitest' {
  interface TaskMeta {
    locale?: string
  }
}
