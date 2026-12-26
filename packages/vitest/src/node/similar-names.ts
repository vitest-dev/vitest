const MAX_SUGGESTIONS = 3
const MIN_WORD_SIMILARITY = 0.6
const MIN_NAME_SIMILARITY = 0.7

export function findSimilarTestNames(pattern: RegExp, testNames: Iterable<string>): string[] {
  const ignoreCase = new RegExp(pattern.source, `${pattern.flags.replace(/[gyi]/g, '')}i`)
  const literal = pattern.source.replaceAll('\\/', '/').toLowerCase()
  // "\d" or "\b" are not a part of the name
  const patternWords = splitWords(pattern.source.replace(/\\[a-z]/gi, ' ')).map((word) => ({
    word,
    similarities: new Map<string, number>(),
  }))

  const getNameSimilarity = (name: string) => {
    const spaceJoined = name.replaceAll(' > ', ' ')
    if (
      ignoreCase.test(name) ||
      ignoreCase.test(spaceJoined) ||
      name.toLowerCase().includes(literal)
    ) {
      return 1
    }
    const nameWords = splitWords(name)
    let matched = 0
    let total = 0
    for (const { word, similarities } of patternWords) {
      let best = 0
      for (const nameWord of nameWords) {
        let similarity = similarities.get(nameWord)
        if (similarity === undefined) {
          similarity = computeSimilarity(word, nameWord)
          similarities.set(nameWord, similarity)
        }
        if (similarity > best) {
          best = similarity
        }
      }
      // longer words say more about the test than words like "is" or "to"
      matched += best * word.length
      total += word.length
    }
    return total ? matched / total : 0
  }

  return Array.from(new Set(testNames), (name) => ({ name, similarity: getNameSimilarity(name) }))
    .filter(({ similarity }) => similarity >= MIN_NAME_SIMILARITY)
    .sort((a, b) => b.similarity - a.similarity || a.name.length - b.name.length)
    .slice(0, MAX_SUGGESTIONS)
    .map(({ name }) => name)
}

export function matchesItself(name: string): boolean {
  try {
    return new RegExp(name).test(name)
  } catch {
    return false
  }
}

function splitWords(text: string): string[] {
  return (
    text
      .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
      .toLowerCase()
      .match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
  )
}

function computeSimilarity(a: string, b: string): number {
  const maxLength = Math.max(a.length, b.length)
  if (Math.min(a.length, b.length) / maxLength < MIN_WORD_SIMILARITY) {
    return 0
  }
  const similarity = 1 - getEditDistance(a, b) / maxLength
  return similarity >= MIN_WORD_SIMILARITY ? similarity : 0
}

function getEditDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
    }
    previous = current
  }
  return previous[b.length]
}
