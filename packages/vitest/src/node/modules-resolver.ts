import type { Vitest } from './core'
import type { TestSpecification } from './test-specification'
import { AffectedModulesResolver } from './affected-modules'
import { RecordedModulesResolver } from './recorded-modules'

export function createModulesResolver(
  vitest: Vitest,
  specifications: ReadonlyArray<TestSpecification>,
): AffectedModulesResolver | RecordedModulesResolver {
  const specs = Array.from(specifications)
  // workers only see the chunks of a bundle, so the recorded files don't include the sources
  const isBundled = specs.some((spec) =>
    Object.values(spec.project.vite.environments).some((environment) => environment.bundledDev),
  )
  return vitest.config.experimental.recordDependencies && !isBundled
    ? new RecordedModulesResolver(vitest, specs)
    : new AffectedModulesResolver(vitest, specs)
}
