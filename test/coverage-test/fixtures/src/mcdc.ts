interface User {
  owner: boolean
}

export function canAccess(user: User, isShared: boolean, isRevoked?: boolean): boolean {
  return (user.owner || isShared) && !isRevoked
}
