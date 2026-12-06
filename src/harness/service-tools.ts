import { SandboxClient } from './sandbox-client'
import type { Run } from '../server/runs'

// the most of a page an agent gets back
const MAX_PAGE_CHARS = 20_000

/**
 * The tools of the harnesses for service runs: start services of the build file with their
 * endpoints, for a person to look at, read a page of one, and take them down. Each harness
 * has the same three in its own shape: the parameters are strings and lists of strings, which
 * every schema of them says.
 */
export interface ServiceTool {
  name: string
  title: string
  description: string
  parameters: { [name: string]: { type: 'string' | 'string[]'; description: string } }
  required: string[]
  call(client: SandboxClient, args: any, signal: AbortSignal): Promise<string>
}

// The parameters as a JSON schema, for MCP, pi and opencode 2.
export function serviceToolSchema(tool: ServiceTool): {
  type: 'object'
  properties: { [name: string]: unknown }
  required: string[]
} {
  return {
    type: 'object',
    properties: Object.fromEntries(
      Object.entries(tool.parameters).map(([name, parameter]) => [
        name,
        parameter.type === 'string'
          ? { type: 'string', description: parameter.description }
          : { type: 'array', items: { type: 'string' }, description: parameter.description },
      ])
    ),
    required: tool.required,
  }
}

// The parameters with the zod of opencode 1.
export function serviceToolArgs(tool: ServiceTool, z: any): { [name: string]: unknown } {
  return Object.fromEntries(
    Object.entries(tool.parameters).map(([name, parameter]) => {
      const type = parameter.type === 'string' ? z.string() : z.array(z.string())
      return [name, (tool.required.includes(name) ? type : type.optional()).describe(parameter.description)]
    })
  )
}

// `web:8080` as the server takes an endpoint
export function parseEndpoint(value: string): { service: string; port: number } {
  const index = value.lastIndexOf(':')
  const port = Number(value.slice(index + 1))
  if (index <= 0 || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${value} is not an endpoint, write it as service:port, such as web:8080`)
  }
  return { service: value.slice(0, index), port }
}

// `preview:web:8080=/mcp,/.well-known` as the server takes a public path of an endpoint: the
// run it is for, the endpoint, and the paths that need no sign-in. The service may hold a colon
// itself, such as `tri-205:preview:preview-management:4200`: the run is up to the first colon,
// the port after the last one, and the service is what is between.
export function parsePublicPath(value: string): { run: string; service: string; port: number; paths: string[] } {
  const equals = value.indexOf('=')
  const endpoint = equals < 0 ? value : value.slice(0, equals)
  const first = endpoint.indexOf(':')
  const last = endpoint.lastIndexOf(':')
  const run = endpoint.slice(0, first)
  const service = endpoint.slice(first + 1, last)
  const port = endpoint.slice(last + 1)
  const paths = equals < 0 ? [] : value.slice(equals + 1).split(',')
  if (
    equals < 0 ||
    first <= 0 ||
    !service ||
    !/^\d+$/.test(port) ||
    Number(port) < 1 ||
    Number(port) > 65535 ||
    paths.some((path) => path === '')
  ) {
    throw new Error(
      `${value} is not a public path, write it as run:service:port=/path,/other, such as preview:web:8080=/mcp`
    )
  }
  return { run, service, port: Number(port), paths }
}

// How a service run stands, for an agent: where its endpoints are and until when.
export function describeServiceRun(run: Run): string {
  const lines = [`run ${run.id}: ${run.state}${run.up ? ` (${run.up.name})` : ''}`]
  if (run.state === 'up') {
    lines.push(`up until ${run.expiresAt}, stop it with services_stop when it is no longer needed`)
    if (run.up?.sleepTtl) {
      lines.push('without a request for a while the services sleep, the next request wakes them')
    }
    for (const endpoint of run.up?.endpoints ?? []) {
      lines.push(`${endpoint.service}:${endpoint.port} -> ${endpoint.url}`)
    }
    if ((run.up?.endpoints ?? []).length > 0) {
      lines.push('a person opens these addresses in a browser and signs in; read a page yourself with endpoint_get')
    }
  } else if (run.error) {
    lines.push(`error: ${run.error}`)
  }
  for (const [task, result] of Object.entries(run.results ?? {})) {
    if (result.status === 'failed') {
      lines.push(`${task} failed${result.error ? `: ${result.error}` : ''}`, ...result.lastLog)
    }
  }
  if (run.state !== 'up') {
    lines.push(`read the log with run_logs { "run": "${run.id}" }`)
  }
  return lines.join('\n')
}

export const SERVICE_TOOLS: ServiceTool[] = [
  {
    name: 'services_up',
    title: 'Start services',
    description:
      'Start services of the published build file on the hammerkit server, with the files of the sandbox (or of ' +
      'a branch), and keep them up for a person to look at: each endpoint (service:port) gets an address of its ' +
      'own behind the sign-in of the server. Answers once they are up, with the addresses and until when they ' +
      'stay. A second start with the same name replaces the first, so its addresses stay the same. Services from ' +
      'the sandbox on a Kubernetes server follow its edits a few seconds after each one: the changed files go into ' +
      'the services that watch their files (continuous), and the others keep the files they started with, unless ' +
      'restart names them, which starts them again with the new files. On a host the services run on the sandbox ' +
      'files themselves, so there is nothing to follow and restart is refused.',
    parameters: {
      services: { type: 'string[]', description: 'The services to start, as the build file names them' },
      endpoints: { type: 'string[]', description: 'The ports to publish, as service:port, such as web:8080' },
      publicPaths: {
        type: 'string[]',
        description:
          'Paths of an endpoint that need no sign-in of the server, for an app that signs in on its own (an MCP ' +
          'client, for one), as run:service:port=/path,/other, such as preview:web:8080=/mcp,/.well-known, or for a ' +
          'service of an included file tri-205:preview:preview-management:4200=/mcp; the run is the name of this run',
      },
      ttl: {
        type: 'string',
        description:
          'How long they stay once ready, such as 2h, then they are removed; the server default when left out',
      },
      sleepTtl: {
        type: 'string',
        description:
          'How long they stay up without a request, such as 30m, then they sleep until the next request wakes ' +
          'them (from a branch only); the server default when left out',
      },
      name: {
        type: 'string',
        description: 'Lower case letters, digits and -; the addresses carry it. The branch when left out',
      },
      branch: {
        type: 'string',
        description: 'Start from this pushed branch of the repository instead of the files of the sandbox',
      },
      restart: {
        type: 'string[]',
        description:
          'The services that start again with the files of the sandbox after an edit of it; the others keep ' +
          'the files they started with. Only with the sandbox, not with branch',
      },
    },
    required: ['services'],
    async call(client, args, signal) {
      const followed = await client.up(
        {
          services: args.services,
          endpoints: (args.endpoints ?? []).map(parseEndpoint),
          publicPaths: (args.publicPaths ?? []).map(parsePublicPath),
          ttl: args.ttl || undefined,
          sleepTtl: args.sleepTtl || undefined,
          name: args.name || undefined,
          branch: args.branch || undefined,
          restart: args.restart?.length ? args.restart : undefined,
        },
        { signal }
      )
      return describeServiceRun(followed.run)
    },
  },
  {
    name: 'endpoint_get',
    title: 'Read a page of an endpoint',
    description:
      'GET a path of an endpoint of a service run started with services_up, signed in as you, and answer its ' +
      'status and body: to check that the app answers before a person opens it.',
    parameters: {
      run: { type: 'string', description: 'The id of the service run' },
      path: { type: 'string', description: 'The path, such as / or /api/health' },
      service: { type: 'string', description: 'The service of the endpoint, the first endpoint when left out' },
    },
    required: ['run', 'path'],
    async call(client, args, signal) {
      const page = await client.fetchEndpoint(args.run, args.path, args.service || undefined, signal)
      const body =
        page.truncated || page.body.length > MAX_PAGE_CHARS
          ? `${page.body.slice(0, MAX_PAGE_CHARS)}\n… (${page.truncated ? 'more than ' : ''}${
              page.body.length
            } characters, the first ${Math.min(MAX_PAGE_CHARS, page.body.length)} shown)`
          : page.body
      return [`GET ${page.url}: ${page.status}${page.type ? ` (${page.type})` : ''}`, '', body].join('\n')
    },
  },
  {
    name: 'services_stop',
    title: 'Stop services',
    description: 'Stop a service run started with services_up: its services and endpoints go.',
    parameters: { run: { type: 'string', description: 'The id of the service run' } },
    required: ['run'],
    async call(client, args) {
      const run = await client.stop(args.run)
      return `run ${run.id}: ${run.state === 'up' ? 'stopping' : run.state}`
    },
  },
]
