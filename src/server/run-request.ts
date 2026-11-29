import { z } from 'zod'
import { parseDuration } from '../utils/units'
import { HASH_PATTERN } from '../remote/bundle'
import { normalizeRepo } from './repo'
import { SANDBOX_ID_PATTERN } from './runs'
import { publicPathProblem } from './public-paths'

const name = z.string().min(1).max(200)

// The name of a service run, one DNS label: the hosts of its endpoints carry it, and a run of
// the same caller with the same name replaces it
export const SERVICE_RUN_NAME_PATTERN = /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/

// endpoints one service run may publish
export const MAX_ENDPOINTS = 5
// public paths one endpoint may have
export const MAX_PUBLIC_PATHS = 10

// what one run may pass after `--`
export const MAX_ARGS = 100
export const MAX_ARGS_BYTES = 16 * 1024

// a path of an endpoint that needs no sign-in of the server, see isPublicPath
const publicPath = z.string().superRefine((path, ctx) => {
  const problem = publicPathProblem(path)
  if (problem) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem })
  }
})

// What `POST /v1/runs` takes. Who is asking and which accounts they may use is
// decided from the token, never from this body; the accounts a run uses are those
// its secrets are read as, which the server derives from the published build file.
const duration = z.string().refine((value) => {
  try {
    parseDuration(value)
    return true
  } catch {
    return false
  }
}, 'expected a duration like 30s, 5m or 1h30m')

// The settings of `hammerkit run` that make sense for a run on a server. What
// the server limits itself (workers, resources) and what only a terminal
// needs (watch, log mode) are left out.
export const runOptionsSchema = z
  .object({
    // as --env
    env: name.optional(),
    // as --filter and --exclude: labels
    filter: z.array(name).max(20).optional(),
    exclude: z.array(name).max(20).optional(),
    // as --cache
    cache: z.enum(['checksum', 'modify-date', 'none']).optional(),
    // as --cache-read-only
    cacheReadOnly: z.boolean().optional(),
    // as --timeout
    timeout: duration.optional(),
    // as --max-timeout: caps every task, also one with a longer timeout of its own
    maxTimeout: duration.optional(),
    // as --no-skip-deps when false
    skipDeps: z.boolean().optional(),
    // as the text after `--`: appended to the last command of the one task the run
    // names, each quoted for its shell. A task that reads a secret or a variable of the
    // server takes none (see refuseArguments).
    args: z
      .array(z.string().refine((arg) => !arg.includes('\0'), 'an argument can not contain a NUL character'))
      .max(MAX_ARGS)
      .refine(
        (args) => args.reduce((total, arg) => total + Buffer.byteLength(arg), 0) <= MAX_ARGS_BYTES,
        `the arguments are longer than ${MAX_ARGS_BYTES / 1024} KiB together`
      )
      .optional(),
  })
  .strict()

export const runRequestSchema = z
  .object({
    // the published version of the build file to run, by its hash
    definition: z.string().regex(HASH_PATTERN, 'expected the hash of a published build file, sha256:...'),
    // tasks by their name in the build file, as on the command line; labels in
    // the options can select tasks instead
    tasks: z.array(name).max(100).default([]),
    source: z.discriminatedUnion('type', [
      z
        .object({
          type: z.literal('ref'),
          // `host/path`, such as github.com/corp/payments; the server reads it from its own
          // sources, a url is never taken from a request
          repo: z.string().transform((value, ctx) => {
            const repo = normalizeRepo(value)
            if (!repo) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'expected a repository like github.com/corp/payments',
              })
              return z.NEVER
            }
            return repo
          }),
          ref: name,
          // the commit the ref has to be at, such as the one a CI job checked out: a ref that
          // moved since is refused, so the run executes the code that was asked for
          commit: z
            .string()
            .regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/, 'expected a full commit hash, 40 or 64 hex digits')
            .optional(),
        })
        .strict(),
      // the name of a tree announced with POST /v1/sources
      z.object({ type: z.literal('upload'), snapshot: z.string().regex(HASH_PATTERN) }).strict(),
      // a sandbox of the caller's, see POST /v1/sandboxes
      z
        .object({
          type: z.literal('sandbox'),
          id: z.string().regex(SANDBOX_ID_PATTERN, 'expected a sandbox id'),
          // a check: run on a copy of the files a push of the sandbox would commit, so what
          // passes counts for that commit (remote verify)
          check: z.literal(true).optional(),
        })
        .strict(),
    ]),
    options: runOptionsSchema.default({}),
    // a service run: these services of the build file, started as `hammerkit up` starts
    // them and kept up until `ttl` ends or the run is cancelled, instead of tasks
    services: z.array(name).max(20).default([]),
    // how long the services stay once they are ready, whether they sleep in between or not;
    // `runs.up.ttl` when left out. At its end they are removed.
    ttl: duration.optional(),
    // how long the services stay up without a request to one of the endpoints, then they
    // sleep until the next request wakes them; `runs.up.sleepTtl` when left out
    sleepTtl: duration.optional(),
    // a second service run of the caller with the same name replaces the first; the branch
    // of the source when left out
    name: z
      .string()
      .regex(SERVICE_RUN_NAME_PATTERN, 'expected lower case letters, digits and -, at most 40, as a DNS label')
      .optional(),
    // ports of the run's services published at hosts of their own, behind the server's sign-in
    endpoints: z
      .array(z.object({ service: name, port: z.number().int().min(1).max(65535) }).strict())
      .max(MAX_ENDPOINTS)
      .default([]),
<<<<<<< origin/agent/tri-262-release-2-2-0
    // the services that start again with the files of their sandbox after an edit of it; the
    // others keep the files they started with (see ServiceRunSpec.restart)
    restart: z.array(name).max(20).optional(),
=======
    // paths of those endpoints that need no sign-in of the server, such as an app's own sign-in
    // for an MCP client; the run they are written for must be the one the run gets (see
    // refusePublicPaths), and the endpoint one the run publishes
    publicPaths: z
      .array(
        z
          .object({
            run: z
              .string()
              .regex(SERVICE_RUN_NAME_PATTERN, 'expected lower case letters, digits and -, at most 40, as a DNS label'),
            service: name,
            port: z.number().int().min(1).max(65535),
            paths: z.array(publicPath).min(1).max(MAX_PUBLIC_PATHS),
          })
          .strict()
      )
      .max(MAX_ENDPOINTS)
      .default([]),
>>>>>>> origin/master
  })
  .strict()
  .refine(
    (request) => request.services.length > 0 || request.tasks.length > 0 || (request.options.filter ?? []).length > 0,
    {
      message: 'name at least one task, or filter by labels',
      path: ['tasks'],
    }
  )
  .refine((request) => request.services.length === 0 || request.tasks.length === 0, {
    message: 'a run names tasks or services, not both',
    path: ['services'],
  })
  .refine(
    (request) =>
      request.services.length === 0 ||
      ((request.options.filter ?? []).length === 0 && (request.options.exclude ?? []).length === 0),
    { message: 'a service run names its services, labels do not select them', path: ['options', 'filter'] }
  )
  .refine((request) => request.services.length === 0 || (request.options.args ?? []).length === 0, {
    message: 'a service run takes no arguments',
    path: ['options', 'args'],
  })
  .refine(
    (request) =>
      request.services.length > 0 ||
      (request.ttl === undefined &&
        request.sleepTtl === undefined &&
        request.name === undefined &&
        request.endpoints.length === 0),
    { message: 'ttl, sleepTtl, name and endpoints are for a run of services', path: ['services'] }
  )
  .refine((request) => (request.restart ?? []).every((service) => request.services.includes(service)), {
    message: 'restart names services the run starts',
    path: ['restart'],
  })
  .refine((request) => !request.restart?.length || request.source.type === 'sandbox', {
    message: 'restart is for a service run from a sandbox, which changes with its files',
    path: ['restart'],
  })
  .refine(
    (request) =>
      new Set(request.endpoints.map((endpoint) => `${endpoint.service}:${endpoint.port}`)).size ===
      request.endpoints.length,
    { message: 'an endpoint is named twice', path: ['endpoints'] }
  )
  .refine((request) => request.publicPaths.length === 0 || request.services.length > 0, {
    message: 'public paths are for a run of services',
    path: ['publicPaths'],
  })
  .superRefine((request, ctx) => {
    const seen = new Set<string>()
    for (const entry of request.publicPaths) {
      const endpoint = `${entry.service}:${entry.port}`
      if (
        !request.endpoints.some((published) => published.service === entry.service && published.port === entry.port)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `a public path names ${endpoint}, which the run does not publish`,
          path: ['publicPaths'],
        })
      }
      if (seen.has(endpoint)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'an endpoint has its public paths named twice',
          path: ['publicPaths'],
        })
      }
      seen.add(endpoint)
    }
  })
  .refine((request) => (request.options.args ?? []).length === 0 || request.tasks.length === 1, {
    message: 'arguments go to one task, name exactly one in tasks',
    path: ['options', 'args'],
  })
  .refine(
    (request) =>
      request.source.type !== 'sandbox' || !request.source.check || (request.options.args ?? []).length === 0,
    { message: 'a check runs the task as the build file says, it takes no arguments', path: ['options', 'args'] }
  )
  .refine((request) => request.source.type !== 'sandbox' || !request.source.check || request.services.length === 0, {
    message: 'a check runs tasks, a run of services keeps them up and passes nothing',
    path: ['services'],
  })

export type RunRequest = z.infer<typeof runRequestSchema>
export type RunOptions = z.infer<typeof runOptionsSchema>
