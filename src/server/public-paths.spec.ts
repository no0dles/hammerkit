import { isPublicPath, publicPathProblem } from './public-paths'

describe('publicPathProblem', () => {
  it('takes a plain path, which is what a public path is written as', () => {
    expect(publicPathProblem('/mcp')).toBeNull()
    expect(publicPathProblem('/.well-known/oauth-protected-resource/mcp')).toBeNull()
  })

  it('says what is wrong with a path that is not plain', () => {
    expect(publicPathProblem('/')).toMatch(/expected a path like/)
    expect(publicPathProblem('mcp')).toMatch(/expected a path like/)
    expect(publicPathProblem('/mcp/')).toMatch(/expected a path like/)
    expect(publicPathProblem('/mcp//x')).toMatch(/expected a path like/)
    expect(publicPathProblem('/mcp?x')).toMatch(/expected a path like/)
    expect(publicPathProblem('/mcp/%2e%2e')).toMatch(/expected a path like/)
    expect(publicPathProblem('/mcp/..')).toBe('a public path has no . or .. segment')
    expect(publicPathProblem('/mcp/./x')).toBe('a public path has no . or .. segment')
  })

  it("refuses the server's own paths", () => {
    expect(publicPathProblem('/.hammerkit')).toBe("the server's own paths can not be public")
    expect(publicPathProblem('/.hammerkit/status')).toBe("the server's own paths can not be public")
  })
})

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
