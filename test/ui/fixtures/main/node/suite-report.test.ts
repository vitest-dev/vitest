import { beforeAll, describe, expect, it } from 'vitest'

describe('successful suite', () => {
  it('successful child', () => {
    expect(true).toBe(true)
  })
})

describe('hook failure suite', () => {
  beforeAll(() => {
    throw new Error('before-all-marker')
  })

  it('blocked child', () => {})
})

describe('child failure suite', () => {
  it('failing child', () => {
    expect({ delivery: 'Standard shipping', items: 2 }, 'direct-child-marker')
      .toEqual({ delivery: 'Express shipping', items: 2 })
  })
})

describe('nested failure suite', () => {
  describe('failing nested suite', () => {
    it('failing nested child', () => {
      throw new Error('nested-child-marker')
    })
  })
})
