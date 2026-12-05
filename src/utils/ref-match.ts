// A name matched by a pattern: `*` takes any characters of one level (never a `/`).
export function segmentMatches(pattern: string, segment: string): boolean {
  const regex = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^/]*')
  return new RegExp(`^${regex}$`).test(segment)
}

// A ref is matched as written: `main`, `release/*` (one level) or `release/**`.
export function matchesRef(patterns: string[], ref: string): boolean {
  return patterns.some((pattern) => {
    const parts = pattern.split('/')
    const target = ref.split('/')
    if (parts[parts.length - 1] === '**') {
      const fixed = parts.slice(0, -1)
      return target.length > fixed.length && fixed.every((part, index) => segmentMatches(part, target[index]))
    }
    return parts.length === target.length && parts.every((part, index) => segmentMatches(part, target[index]))
  })
}
