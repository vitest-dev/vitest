import type { VCSProvider, VCSProviderOptions } from './vcs'
import { stat } from 'node:fs/promises'
import { findForceRerunTriggers } from './force-rerun-triggers'

/**
 * Reports a dependency as changed when its modification time is newer than the run that recorded it.
 * A dependency without a recorded time is always changed. Files matched by `forceRerunTriggers`
 * are also reported when they changed since the last run of the tests.
 */
export class MtimeVCSProvider implements VCSProvider {
  async findChangedFiles(options: VCSProviderOptions): Promise<string[]> {
    const dependencies = await options.resolver.getDependencies()
    const changed = await Promise.all(
      dependencies.map(async ({ file, recordedAt }) => {
        if (recordedAt == null) {
          return file
        }
        const stats = await stat(file).catch(() => null)
        return !stats || stats.mtimeMs > recordedAt ? file : null
      }),
    )
    const result = new Set(changed.filter((file) => file != null))

    const lastRun = dependencies.reduce(
      (oldest, { recordedAt }) => (recordedAt != null && recordedAt < oldest ? recordedAt : oldest),
      Infinity,
    )
    if (lastRun !== Infinity) {
      const triggers = await findForceRerunTriggers(options.root, options.forceRerunTriggers)
      await Promise.all(
        triggers.map(async (file) => {
          const stats = await stat(file).catch(() => null)
          if (!stats || stats.mtimeMs > lastRun) {
            result.add(file)
          }
        }),
      )
    }

    return Array.from(result)
  }
}
