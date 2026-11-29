import { isPublicPath } from './public-paths'

describe('isPublicPath', () => {
  const paths = ['/mcp', '/.well-known']

  it('matches a public path and everything below it, by its segments', () => {
    expect(isPublicPath(paths, '/mcp')).toBe(true)
    expect(isPublicPath(paths, '/mcp/')).toBe(true)
    expect(isPublicPath(paths, '/mcp/oauth/token')).toBe(true)
    expect(isPublicPath(paths, '/.well-known/oauth-authorization-server')).toBe(true)
    expect(isPublicPath(paths, '/.well-known/oauth-protected-resource/mcp')).toBe(true)
  })

  it('ignores the query of the request', () => {
    expect(isPublicPath(paths, '/mcp?session=1')).toBe(true)
  })

  it('matches no other path, nor one that only starts with a public path', () => {
    expect(isPublicPath(paths, '/mcpx')).toBe(false)
    expect(isPublicPath(paths, '/mcp-x/token')).toBe(false)
    expect(isPublicPath(paths, '/page/mcp')).toBe(false)
    expect(isPublicPath(paths, '/well-known')).toBe(false)
    expect(isPublicPath(paths, '/')).toBe(false)
  })

  it('matches nothing when the endpoint has no public paths', () => {
    expect(isPublicPath(undefined, '/mcp')).toBe(false)
    expect(isPublicPath([], '/mcp')).toBe(false)
  })

  it('refuses a path that is not in its plain form, so the app gets the path that was matched', () => {
    for (const path of [
      '/mcp/../admin',
      '/mcp/..',
      '/mcp/./admin',
      '/mcp/%2e%2e/admin',
      '/mcp/..%2fadmin',
      '/mcp%2F..%2Fadmin',
      '/mcp/%6Fauth',
      '/mcp//admin',
      '//mcp',
      '/mcp\\..\\admin',
      '/mcp;x/admin',
      '/MCP',
    ]) {
      expect(isPublicPath(paths, path), path).toBe(false)
    }
  })
})
