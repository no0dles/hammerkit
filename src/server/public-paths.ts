// A segment of a path a public path or a request is made of: letters, digits and . _ ~ -
const SEGMENT = /^[A-Za-z0-9._~-]+$/
const isDotSegment = (segment: string) => segment === '.' || segment === '..'

/**
 * Why a configured public path (such as `/mcp` or `/.well-known`) can not be one, or null
 * when it can. It is a path of plain segments with no `.` or `..`, and never the server's own.
 */
export function publicPathProblem(path: string): string | null {
  const segments = path.slice(1).split('/')
  if (!path.startsWith('/') || segments.some((segment) => !SEGMENT.test(segment))) {
    return 'expected a path like /mcp or /.well-known, with letters, digits, . _ ~ - and /'
  }
  if (segments.some(isDotSegment)) {
    return 'a public path has no . or .. segment'
  }
  if (segments[0] === '.hammerkit') {
    return "the server's own paths can not be public"
  }
  return null
}

/**
 * Whether a request for `target` (the request target, query included) is for one of the
 * public paths of its endpoint, which is the path itself and everything below it, by
 * segments: `/mcp` takes `/mcp/oauth/token`, not `/mcpx`. A target that is not in its plain
 * form (an empty, dot, or escaped segment, a backslash, a `%`) is never public: such a path
 * could read as another one to the app, so it needs the sign-in like any other.
 */
export function isPublicPath(publicPaths: readonly string[] | undefined, target: string): boolean {
  if (!publicPaths?.length) {
    return false
  }
  const path = target.split('?')[0]
  if (!path.startsWith('/')) {
    return false
  }
  const segments = path.slice(1).split('/')
  // a trailing slash is an empty last segment, which a request may end with
  const plain = segments.every(
    (segment, index) => (segment !== '' || index === segments.length - 1) && (segment === '' || SEGMENT.test(segment))
  )
  if (!plain || segments.some(isDotSegment)) {
    return false
  }
  return publicPaths.some((publicPath) => {
    const wanted = publicPath.slice(1).split('/')
    return segments.length >= wanted.length && wanted.every((segment, index) => segments[index] === segment)
  })
}
