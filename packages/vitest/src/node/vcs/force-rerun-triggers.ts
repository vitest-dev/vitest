import { glob } from 'tinyglobby'

export function findForceRerunTriggers(
  root: string,
  patterns: string[] | undefined,
): Promise<string[]> {
  if (!patterns?.length) {
    return Promise.resolve([])
  }
  return glob(patterns, {
    cwd: root,
    absolute: true,
    dot: true,
    onlyFiles: true,
    expandDirectories: false,
    ignore: ['**/node_modules/**', '**/.git/**'],
  })
}
