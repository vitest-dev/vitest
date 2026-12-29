export { expect, test } from './import-durations-25ms'

await new Promise(resolve => setTimeout(resolve, 50))
