import { SandboxClient } from './sandbox-client'
import { parsePublicPath, SERVICE_TOOLS } from './service-tools'

const endpointGet = SERVICE_TOOLS.find((tool) => tool.name === 'endpoint_get')!
const servicesUp = SERVICE_TOOLS.find((tool) => tool.name === 'services_up')!

describe('parsePublicPath', () => {
  it('reads run:service:port=paths, the paths separated by commas', () => {
    expect(parsePublicPath('preview:preview-management:4200=/mcp,/.well-known')).toEqual({
      run: 'preview',
      service: 'preview-management',
      port: 4200,
      paths: ['/mcp', '/.well-known'],
    })
  })

  it('reads a service of an included file, which has a colon in its name', () => {
    expect(parsePublicPath('tri-205:preview:preview-management:4200=/mcp,/.well-known')).toEqual({
      run: 'tri-205',
      service: 'preview:preview-management',
      port: 4200,
      paths: ['/mcp', '/.well-known'],
    })
  })

  it('reads a service with several colons, and a service whose name looks like a port', () => {
    expect(parsePublicPath('run:a:b:c:80=/x')).toEqual({ run: 'run', service: 'a:b:c', port: 80, paths: ['/x'] })
    expect(parsePublicPath('run:web:8080:80=/x')).toEqual({ run: 'run', service: 'web:8080', port: 80, paths: ['/x'] })
  })

  it('refuses a port outside 1 to 65535', () => {
    expect(() => parsePublicPath('run:web:0=/x')).toThrow(/is not a public path/)
    expect(() => parsePublicPath('run:web:65536=/x')).toThrow(/is not a public path/)
    expect(parsePublicPath('run:web:65535=/x').port).toBe(65535)
  })

  it('refuses a value with no colon, or with a single colon', () => {
    expect(() => parsePublicPath('web=/x')).toThrow(/is not a public path/)
    expect(() => parsePublicPath('run:80=/x')).toThrow(/is not a public path/)
  })

  it('refuses a value without a run, a port or paths', () => {
    expect(() => parsePublicPath('web:8080=/mcp')).toThrow(/is not a public path, write it as run:service:port=/)
    expect(() => parsePublicPath('preview:web:http=/mcp')).toThrow(/is not a public path/)
    expect(() => parsePublicPath('preview:web:8080')).toThrow(/is not a public path/)
    expect(() => parsePublicPath('preview:web:8080=/mcp,')).toThrow(/is not a public path/)
    expect(() => parsePublicPath('preview::8080=/mcp')).toThrow(/is not a public path/)
    expect(() => parsePublicPath(':web:8080=/mcp')).toThrow(/is not a public path/)
  })
})

describe('services_up with public paths', () => {
  it('starts the services with the public paths they are given', async () => {
    let sent: unknown
    const client = {
      up: async (request: unknown) => {
        sent = request
        return { run: { id: 'run_1', state: 'queued' } }
      },
    } as unknown as SandboxClient
    await servicesUp.call(
      client,
      {
        services: ['preview-management'],
        endpoints: ['preview-management:4200'],
        publicPaths: ['preview:preview-management:4200=/mcp,/.well-known'],
      },
      new AbortController().signal
    )
    expect(sent).toMatchObject({
      publicPaths: [{ run: 'preview', service: 'preview-management', port: 4200, paths: ['/mcp', '/.well-known'] }],
    })
  })
})

function clientAnswering(body: string, truncated: boolean): SandboxClient {
  return {
    fetchEndpoint: async () => ({ url: 'https://web.example/', status: 200, type: 'text/html', body, truncated }),
  } as unknown as SandboxClient
}

describe('endpoint_get', () => {
  const signal = new AbortController().signal

  it('answers a short page in full', async () => {
    expect(await endpointGet.call(clientAnswering('<h1>hi</h1>', false), { run: 'run_1', path: '/' }, signal)).toBe(
      'GET https://web.example/: 200 (text/html)\n\n<h1>hi</h1>'
    )
  })

  it('shows the start of a long page and says that there was more', async () => {
    const long = await endpointGet.call(clientAnswering('x'.repeat(30_000), false), { run: 'r', path: '/' }, signal)
    expect(long).toContain('… (30000 characters, the first 20000 shown)')
    const cut = await endpointGet.call(clientAnswering('x'.repeat(30_000), true), { run: 'r', path: '/' }, signal)
    expect(cut).toContain('… (more than 30000 characters, the first 20000 shown)')
    const short = await endpointGet.call(clientAnswering('x'.repeat(10), true), { run: 'r', path: '/' }, signal)
    expect(short).toContain('… (more than 10 characters, the first 10 shown)')
  })
})
