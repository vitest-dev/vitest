import { vi } from 'vitest'

export const mock = vi.fn()
export const mockContext = vi.fn().mock

export function toMock(value: unknown) {
  return vi.isMockFunction(value) ? value : undefined
}

const greet = vi.fn<(name: string) => string>()

export const whenGreet = vi.when(greet)
export const whenGreetAlice = vi.when(greet).calledWith('Alice').thenReturn('Hello, Alice')
export const when = vi.when
