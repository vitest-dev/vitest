interface User {
  name?: string
  address?: { city?: string }
  greet?: () => string
}

export function getName(user?: User) {
  return user?.name
}

export function getCity(user?: User) {
  return user?.address?.city
}

export function greet(user: User) {
  return user.greet?.()
}

export function getKey(user: User | undefined, key: 'name') {
  return user?.[key]
}

export function ignored(user?: User) {
  /* istanbul ignore next -- @preserve */
  return user?.name
}
