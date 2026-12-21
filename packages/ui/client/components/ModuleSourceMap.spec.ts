import type { SourceMapSegment } from '@jridgewell/trace-mapping'
import { encodedMappings, TraceMap } from '@jridgewell/trace-mapping'
import { expect, it } from 'vitest'
import { page, render } from '~/test'
import ModuleSourceMap from './ModuleSourceMap.vue'

it('syncs mapped lines in either direction and follows offscreen ranges on hover', async () => {
  const sources = ['input.ts']
  const lines = Array.from({ length: 60 }, (_, i) => `item${i}`)
  const order = lines.map((_, i) => i)
  order[1] = 55
  order[55] = 1
  const mappings = encodedMappings(
    new TraceMap({
      version: 3,
      names: [],
      sources,
      mappings: [
        ...Array.from({ length: 10 }, () => []),
        ...order.map((i): SourceMapSegment[] => [[0, 0, i, 0]]),
      ],
    }),
  )
  await render(ModuleSourceMap, {
    props: {
      map: { sources, names: [], mappings },
      source: lines.join('\n'),
      code: '\n'.repeat(10) + order.map((i) => `output${i}`).join('\n'),
    },
  })

  const source = page.getByLabelText('Source code')
  const transformed = page.getByLabelText('Transformed code')
  const left = source.element()
  const right = transformed.element()
  left.style.maxHeight = right.style.maxHeight = '150px'
  const item = source.getByText('item1', { exact: true })
  await item.hover()
  await expect
    .element(transformed.getByText('output1', { exact: true }))
    .toHaveAttribute('data-active', 'true')
  await expect.poll(() => right.scrollTop).toBeGreaterThan(0)
  expect(left.scrollTop).toBe(0)

  await page.getByRole('button', { name: 'Next mapping' }).hover()
  const lineHeight = Number.parseFloat(getComputedStyle(item.element()).lineHeight)
  left.scrollTop = 20 * lineHeight
  await expect.poll(() => right.scrollTop).toBe(30 * lineHeight)
  right.scrollTop = 45 * lineHeight
  await expect.poll(() => left.scrollTop).toBe(35 * lineHeight)
})

it('links reordered ranges and repeated references across original files', async () => {
  const sources = ['math.ts', 'default.ts']
  const names = ['second']
  const mappings = encodedMappings(
    new TraceMap({
      version: 3,
      sources,
      names,
      mappings: [[[0, 0, 0, 6, 0], [1], [4, 0, 0, 0], [5], [8, 0, 0, 6, 0]], [[0, 1, 1, 0]]],
    }),
  )
  await render(ModuleSourceMap, {
    props: {
      map: { sources, names, mappings, sourcesContent: ['first second', '\r\nfallback'] },
      source: '',
      code: 'b + a + b\nc',
    },
  })

  const source = page.getByRole('region', { name: 'Source' })
  const generated = page.getByRole('region', { name: 'Transformed' })
  const second = source.getByText('second', { exact: true })
  await expect.element(second).toHaveAttribute('data-active', 'true')
  await expect
    .element(generated.getByText('b', { exact: true }).first())
    .toHaveAttribute('data-active', 'true')
  await source.getByText('first', { exact: true }).click()
  await expect
    .element(generated.getByText('a', { exact: true }))
    .toHaveAttribute('data-active', 'true')
  await generated.getByText('b', { exact: true }).last().click()
  await expect.element(second).toHaveAttribute('data-active', 'true')
  await page.getByRole('button', { name: 'Next mapping' }).click()
  await expect.element(source.getByText('fallback')).toHaveAttribute('data-active', 'true')
  await expect.element(source.getByText('2:1')).toBeVisible()
  await expect.element(page.getByRole('button', { name: 'Next mapping' })).toBeDisabled()
})

it('uses the module source when the map omits source content and preserves unmapped text', async () => {
  await render(ModuleSourceMap, {
    props: {
      map: { sources: ['input.ts'], names: [], mappings: ';EAAA,C' },
      source: 'foo',
      code: '\n  x;',
    },
  })
  const generated = page.getByRole('region', { name: 'Transformed' })
  await expect
    .element(page.getByRole('region', { name: 'Source' }).getByText('foo'))
    .toHaveAttribute('data-active', 'true')
  await expect
    .element(generated.getByText('x', { exact: true }))
    .toHaveAttribute('data-active', 'true')
  await expect.element(generated.getByText(';')).not.toHaveAttribute('data-active')
  await expect.element(generated.getByText('2:3')).toBeVisible()
})

it('does not draw a link for a map without source positions', async () => {
  await render(ModuleSourceMap, {
    props: {
      map: { sources: ['input.ts'], names: [], mappings: 'A' },
      source: 'input',
      code: 'generated',
    },
  })
  await expect.element(page.getByText('No matching source positions found.')).toBeVisible()
})
