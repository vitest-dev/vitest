import type { RunnerTask, RunnerTestSuite, SerializedRootConfig } from 'vitest'

export function isSuite(task: RunnerTask): task is RunnerTestSuite {
  return Object.hasOwn(task, 'tasks')
}

export function caseInsensitiveMatch(target: string, str2: string) {
  if (typeof target !== 'string' || typeof str2 !== 'string') {
    return false
  }
  return target.toLowerCase().includes(str2.toLowerCase())
}

export function formatTime(time: number): string {
  if (time > 1000) {
    return `${(time / 1000).toFixed(2)}s`
  }
  return `${Math.round(time)}ms`
}

export function formatPreciseTime(time: number): string {
  if (time > 1000) {
    return `${(time / 1000).toFixed(2)}s`
  }
  return `${time.toFixed(2)}ms`
}

export interface ModuleLabelItem {
  id: string
  raw: string
  splits: string[]
  readonly splitsCopy: string[]
  candidate: string
  finished: boolean
}

export function calcExternalLabels(labels: ModuleLabelItem[]): Map<string, string> {
  const result: Map<string, string> = new Map()
  const splitMap: Map<string, number[]> = new Map()
  const firsts: number[] = []
  while (true) {
    let finishedCount = 0
    labels.forEach((label, i) => {
      const { splits, finished } = label
      // record the candidate as final label text when label is marked finished
      if (finished) {
        finishedCount++
        const { raw, candidate } = label
        result.set(raw, candidate)
        return
      }
      if (splits.length === 0) {
        label.finished = true
        return
      }
      const head = splits[0]
      if (splitMap.has(head)) {
        label.candidate += label.candidate === '' ? head : `/${head}`
        splitMap.get(head)?.push(i)
        splits.shift()
      } else {
        splitMap.set(head, [i])
        // record the index of the label where the head first appears
        firsts.push(i)
      }
    })
    // update candidate of label which index appears in first array
    firsts.forEach((i) => {
      const label = labels[i]
      const head = label.splits.shift()
      label.candidate += label.candidate === '' ? head : `/${head}`
    })
    splitMap.forEach((value) => {
      if (value.length === 1) {
        const index = value[0]
        labels[index].finished = true
      }
    })
    splitMap.clear()
    firsts.length = 0
    if (finishedCount === labels.length) {
      break
    }
  }
  return result
}

export function createModuleLabelItem(module: string): ModuleLabelItem {
  let raw = module
  if (raw.includes('/node_modules/')) {
    raw = module.split(/\/node_modules\//g).pop()!
  }
  const splits = raw.split(/\//g)
  return {
    raw,
    splits,
    splitsCopy: [...splits],
    candidate: '',
    finished: false,
    id: module,
  }
}

export function getExternalModuleName(module: string) {
  const label = createModuleLabelItem(module)
  return label.raw
}

export function getDurationClass(duration: number) {
  if (duration >= 500) {
    return 'text-fail'
  }
  if (duration >= 100) {
    return 'text-warn'
  }
}

const badgeColors = {
  red: 'var(--fail)',
  green: 'var(--pass)',
  yellow: 'var(--warn)',
  cyan: 'var(--cyan)',
  blue: 'var(--blue)',
  magenta: 'var(--magenta)',
}

export function getBadgeNameColor(name: string | undefined) {
  if (!name) {
    return ''
  }
  const index = name.split('').reduce((acc, v, idx) => acc + v.charCodeAt(0) + idx, 0)
  const colors = [badgeColors.yellow, badgeColors.cyan, badgeColors.blue, badgeColors.magenta]
  return colors[index % colors.length]
}

export function getProjectConfigByName(
  // TODO: config shouldn't be partial in valid app lifetime. rework later.
  config: Partial<SerializedRootConfig>,
  projectName: string | undefined,
) {
  return config.projects?.find((project) => project.name === projectName)
}

export function getProjectBadgeStyle(
  config: Partial<SerializedRootConfig>,
  projectName: string | undefined,
) {
  const color = getProjectConfigByName(config, projectName)?.color
  if (color === 'black' || color === 'white') {
    return { backgroundColor: color, color: color === 'black' ? 'white' : 'black' }
  }
  return { color: color ? badgeColors[color] : getBadgeNameColor(projectName) }
}
