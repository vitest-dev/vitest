import type { TestSpecification } from '../test-specification'
import { createRandomSource, deriveSeed } from '@vitest/utils/random-source'
import { BaseSequencer, compareSpecifications } from './BaseSequencer'

export class RandomSequencer extends BaseSequencer {
  public async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    // the glob order can change between runs, so only the seed may decide the order
    const sorted = [...files].sort(compareSpecifications)
    return createRandomSource(deriveSeed(['files', this.ctx.config.seed])).shuffle(sorted)
  }
}
