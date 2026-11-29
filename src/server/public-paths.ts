// What a public path of an endpoint is written as: a path of plain segments, of letters, digits
// and . _ ~ -, such as /mcp or /.well-known. Paths that need no sign-in of the server are for
// an app's own sign-in, which a client such as an MCP client makes without the server's.
export const PUBLIC_PATH_PATTERN = /^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/
const PLAIN_SEGMENT = /^[A-Za-z0-9._~-]*$/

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
  const plain = segments.every(
    (segment, index) =>
      (segment !== '' || index === segments.length - 1) &&
      PLAIN_SEGMENT.test(segment) &&
      segment !== '.' &&
      segment !== '..'
  )
  if (!plain) {
    return false
  }
  return publicPaths.some((publicPath) => {
    const wanted = publicPath.slice(1).split('/')
    return segments.length >= wanted.length && wanted.every((segment, index) => segments[index] === segment)
  })
}
