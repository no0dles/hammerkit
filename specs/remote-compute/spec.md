# Feature Specification: Remote Compute

**Status**: Draft, implementation in progress (ADR-0009, ADR-0010; sandboxes in ADR-0011, built on a host). Delivered in phases; later phases are marked.

**Input**: run tasks on machines the team operates, so a laptop or a coding agent keeps working locally while heavy or platform-specific work runs elsewhere, with outputs staying on the remote until someone asks for them, and with authorization decided by OAuth alone.

## Goals

1. Tasks run on **servers** that an operator sets up. Agents and developers need no virtualisation and no credentials other than an OAuth login.
2. A task states **what it needs** (platform, CPU, memory) and which **runner** it belongs on; the server places it. Local (non-container) tasks are supported for tooling that cannot run in a container (Xcode, a Windows SDK).
3. **Outputs stay remote.** `node_modules` is not copied back. An agent or person reads, searches or fetches selected parts on demand, by CLI or MCP.
4. **Who may use which service account is decided by the server** from the caller's OAuth identity, not by anything in the project.
5. The build file works unchanged locally and remotely.

## Architecture

```
callers: CLI, agents, MCP / Open WebUI, CI           OAuth only
        |  HTTPS: submit run, stream events, read outputs
        v
hammerkit server
  - OAuth resource server (iss, aud, exp checked; several issuers)
  - policy: entitlements (caller -> level on service accounts, builds, repos); the accounts of a run are derived from the secrets of the published build file
  - scheduler: plans and orchestrates the graph with the existing engine, places tasks
  - run registry: runs, state, logs, handles; streams events
        |
        v
backend: this machine (docker, local tools)  |  Kubernetes (Jobs on node pools)  |  later: more
  - holds the provider credentials, resolves secrets, executes, pushes outputs to the cache, serves reads
```

### Deployment modes

| Mode | The server runs on | Tasks run | Scale |
|---|---|---|---|
| **Host** | A machine (Linux, a Mac, Windows) | On that machine via the docker and local runtimes | One machine; runs queue when it is full |
| **Kubernetes** (built, experimental) | A cluster | As Jobs, one namespace per user, placed on node pools by node selector (`kubernetes.io/os`, `kubernetes.io/arch`, labels); a pod waits for a node or for room in the quota | The cluster |

**Kubernetes backend (built).** `backend.type: kubernetes`. The server plans and drives a run as on a host, in a process of its own; its container tasks become Jobs and its services Deployments, through the engine's Kubernetes runtime with the server's settings in place of a build file's environment.

- A namespace per caller (`namespacePrefix` and a hash of issuer and subject) with the operator's `ResourceQuota` (`quota`) and a `LimitRange` of default requests (`defaultResources`). The runs of one caller execute one after the other (a task's objects are named after its cache id); different callers run side by side. Everything a run makes carries `hammerkit.dev/run` (a hex digest of the run id, a valid label value) and is deleted when the run ends; the end waits for its pods and claims to be gone, and what a run left when the server stopped is deleted when the caller's next run starts. The registry keeps a caller's next run queued (`runningPerCaller`), so it holds no slot or timer.
- A caller's namespace is isolated: the server refuses a namespace it did not make (`hammerkit.dev/managed`), labels it Pod Security `baseline`, binds `runRole` (a ClusterRole) to itself there only, and puts in a NetworkPolicy that admits ingress to pods with an open network from the namespace only, and one that lets pods with an open network and egress proxies reach the namespace, DNS, any address outside `deniedEgress` (the link-local metadata ranges and the private ones by default, so `open` is the internet) and the addresses of `allowedEgress`, and one that admits no ingress to egress proxies (`hammerkit.dev/network: proxy`), so a proxy whose own policy went before its pod ended takes no connections. Policies add up, so the first two don't select the pods of limited items (`hammerkit.dev/network: limited`): their own policy alone decides, with no DNS. `backend.networkPolicy: enforced` states that the cluster enforces NetworkPolicy; without it a limited task fails. Containers run without privilege escalation or `NET_RAW`, with the runtime's seccomp profile, and without a token of the cluster. The server's own rights across the cluster are namespaces get/create (and list, with sandboxes), rolebindings and `bind` on `runRole`.
- `pools` place pods (`platform` linux/amd64 or arm64, `nodeSelector`, `tolerations`); container tasks and services use the first. A local task runs in the `toolImage` of the first pool that offers its declared `platform`; macOS and Windows tasks have no pool.
- Secrets of providers are read in the Job, never by the server: an init container per secret in the provider's image (`backend.providers.<name>.image`), with that account's credential under `/var/run/hammerkit/account` from `accounts.<name>.kubernetes`: a token of a ServiceAccount of the server's namespace (TokenRequest for each Job right before it is made, an hour, `audience`, for workload identity federation) and/or the files of a Secret there. The task container mounts the values only, and its output is masked in the pod (`awk`), since the server never sees them. Every account with providers needs `kubernetes` on this backend, and a secret of one without it fails before anything is minted: the command never runs as the node's or the image's identity. A provider secret on a service and one with `cache: true` are refused at publish for now.
- What a run copies or mounts comes from its checkout only: `src` and `generates` outside the bundle are refused at publish, and before a run and before each item runs every `src`, `generates` and mount is walked and refused when it leaves the checkout or goes through a symbolic link (src/file/within-root.ts).
- The cache stays on the server, per source trust as on a host, keyed by the architecture of the pool a task runs on; outputs move between a task's claim and the cache, and sources from the checkout into the claim, with the engine's store and restore pods. The `!` exclusions of `src` are not applied by that copy yet.
- `network` is the engine's `NetworkPolicy` and egress proxy (task-network spec), with the run label and the first pool's placement on the policy and proxy. A limited pod waits in its first init container until the policy holds, and a run's policies are removed only after its pods are gone. A task that reads a provider's secret keeps an open network: its init containers share the pod's policy (refused at publish, and the task fails when a run's ceiling would limit it).
- Not built: a limited network for a task with provider secrets (needs the secrets read in a pod of their own), Windows nodes, a cache in a registry or bucket, `cache: true` digests from a prepare Job, provider secrets on services.

A run executes on **one server**. A graph needing a platform the server does not offer (a Mac task against a Linux cluster) fails at plan time naming the constraint; the Mac is its own server and a second invocation. Routing a run across several servers is a later step; every server publishes its capabilities (platforms, pools, resources) from the start so it can be built on.

### Identities

| Caller | Credential | Entitlement entry |
|---|---|---|
| Developer | Interactive OAuth login (browser or device code); short-lived token | `sub` of the person, or a group |
| Agent | Its own OAuth client-credentials identity | the client's `sub`, with only the accounts that agent needs |
| CI | The job's own OIDC token from the CI platform, exchanged at the server; nothing stored in CI | issuer + claims (repository, branch, environment) |

The server accepts several issuers (the company IdP and each CI platform).

### Policy (server config, reviewed like code)

```yaml
secretProviders:                  # commands, the operator's, never a build file's
  gsm: { command: [gcloud, secrets, versions, access, latest, '--secret={{ref}}'] }
accounts:                         # the catalog; a secret names one of these
  op-payments-dev:
    providers: { gsm: { env: { CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: /etc/hammerkit/dev.json } } }
    source: [ref, upload, sandbox] # sandbox runs only for accounts that list it
  op-payments-prod:
    providers: { gsm: { env: { CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: /etc/hammerkit/prod.json } } }
    source: [ref]                 # production accounts only for reviewed code
    refs: [main, 'release/*']
sources:                          # where code may come from, host/path patterns, most specific first
  - match: github.com/corp/*
    secret: { from: 'gsm:github-token', account: scm }   # a reserved account, no caller uses it; reads, and pushes sandboxes (who may push where is on the entitlement)
runtimes: [docker]                # what tasks may run on; `local` has to be allowed by name
approvals: { timeout: 1h, maxWaiting: 100, cooldown: 10m }   # timeout unset: until somebody decides
runs:
  env: { allow: [PATH, DOCKER_HOST] }   # the only variables of the server a run sees
  limits: { waiting: 10, queued: 20, running: 2 }   # per caller, 429 over it
  maxDuration: 1h
  network: open                   # the most a task or service reaches besides its needs, as a task's `network`
sandboxes:                        # ADR-0011
  runtimes: [docker]              # default: docker when the server runs containers
  network: { allow: [registry.npmjs.org] }   # default none; within runs.network
  env: { allow: [] }              # the variables of runs.env an env: secret of a sandbox run reads
  limits: { count: 5, bytes: 20Gi }
  total: 500Gi
entitlements:
  - subject: { iss: https://idp.corp, sub: 4f1c... }
    accounts: { op-payments-dev: use, op-payments-prod: request }
    repos: [github.com/corp/*]    # the repositories a ref run may name
    sandboxes:                    # the repositories it may keep sandboxes of; absent means none
      - repo: github.com/corp/payments
        branches:                 # a type per branch pattern
          'agent/**': push        # start a sandbox from it, and push to it
          main: pull              # start a sandbox from it only
      - repo: github.com/corp/*
        branches: { main: pull }
    builds: run                   # run | propose | publish, each includes the lower
  - group: { iss: https://idp.corp, name: release-managers }
    accounts: { op-payments-prod: use }
  - claims: { iss: https://token.actions.githubusercontent.com, match: { repository: corp/payments, ref: refs/heads/main } }
    accounts: { op-payments-dev: use }
    repos: [github.com/corp/payments]
    builds: publish
backend:
  type: host                      # host | kubernetes (namespace, pools, providers, quota; see Deployment modes)
  platform: { os: linux, arch: amd64 }
```

- Matching uses issuer and `sub` from the validated token only. Default deny: no entry, no account.
- `source: upload` is the caller's working tree; `source: ref` is a git ref the server checks out itself.
- A published build file may name accounts but must not define providers or accounts; they come from the server config.
- No account is named in a run request, on a task or by a default: the accounts of a run are the accounts of the secrets of the tasks it executes, derived by the engine from the hash-pinned files and the run's scope. A task without secrets holds no credentials and needs no account. On a server a provider secret must name its `account`, `file:` secrets are refused and `env:` secrets only read variables of `runs.env.allow`.
- Every grant decision is logged with issuer, `sub`, matched entitlements and accounts.
- A run from `source: ref` names a repository (`host/path`) and a ref in the request, never a url. The caller's `repos` and the operator's `sources` both have to cover it. The ref is pinned to a commit when the run is submitted and the executor fails if the ref moved, so what was approved is what runs. The read credential is a secret of a provider read as a reserved account, handed to git for one fetch through its environment, and masked in logs.
- A run executes in a process of its own with a private home directory, a cache namespace per source trust, the allowlisted environment, and no other secret than those of its accounts. A published build file may not name an environment, a Kubernetes service, a cache backend, a mount or a `src` outside the bundle or a runtime the operator did not allow, and a `file:` secret is refused: where things run and what is read from the machine is the operator's. A service volume named like a path is refused too (docker would bind that path of the host). On a Docker host, the services' volumes get a scope of the caller and the source in front of their names, and open containers are on a network of the run, not the default bridge, so runs and callers don't reach each other; the LAN and the metadata address are the host firewall's to block.
- A run answers how each of its tasks went (built): `results` in `GET /v1/runs/<id>` has per task the status, exit code, duration, cache hit or the causes of a miss (the engine's `explain`), and its last 20 lines, kept past the log cap. `?wait=` (up to 50 seconds, under a proxy's idle timeout) answers once the run is over, for clients that can not hold the event stream (an agent's tool call). `GET /v1/runs/<id>/logs` reads numbered lines with `task`, `tail`, `from`/`limit` and `grep` (a fixed string, never a regular expression of the caller) with `context`, from an index of the lines built once as the log grows, so a read costs its window.
- **On a Kubernetes backend** (built, see the Kubernetes backend below):
  - Each caller's namespace is its own tenant. The server holds a `RoleBinding` per caller namespace, never a cluster-wide binding on pods or Secrets. Each caller namespace gets an ingress `NetworkPolicy` that admits its own pods only, and an egress one that allows the namespace, DNS, any address outside `deniedEgress`, which holds the metadata ranges (`169.254.0.0/16`, `fe80::/10`) and the private ones (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `fc00::/7`) by default, and the operator's exceptions in `allowedEgress`. Both select only pods without a network limit: policies add up, so a limited pod's own policy alone decides what it reaches. Pod Security is `baseline`, not `restricted`: `restricted` requires non-root containers, which most build images are not. Containers get the rest of `restricted` that build images tolerate: no privilege escalation, no `NET_RAW`, the runtime's seccomp profile.
  - An account is resolved in the Job with credentials minted for that account (workload identity, or a token minted per Job just before it starts, so a long first command or a pending pod doesn't outlive it). An account without `kubernetes` credentials is refused on a Kubernetes backend; nothing falls back to the node's or the server's own identity.
- A run can pass [arguments](../task-arguments/spec.md) to exactly one task in `options.args` (up to 100, 16 KiB together). The run is refused when its task, a dependency or a needed service reads a secret or a credential of the server's environment. `runs.args: declared` passes them only to a task with `args: true` (task-arguments FR-010). `runs.network` is a [network](../task-network/spec.md) ceiling for every run, checked at publish: a version whose tasks or services ask for more is refused. `runs.secretNetwork` (default `open`, not breaking; Pascal, 2026-10-24, D3) is a lower ceiling, checked the same way, for every task or service that reads a secret or a credential of the server's environment. On a Kubernetes backend such a task reads a provider's secret under a limited network through its egress proxy: `backend.providers.<name>.allow` names the provider's hosts, which the proxy passes only to a tunnel on port 443 with its token, a new one per run in a Secret that only the init containers reading secrets get. On that backend a local task runs in a tool image and may be limited too. A version's plan shows each item's last command (`command`), its `network` and its `args`.
- Per caller (issuer and subject) the server limits the runs that wait for an approval, that wait in the queue and that execute at once (`429` over the first two); a run is stopped after `runs.maxDuration` and its log is capped. Runs are written to the storage directory when their state changes, and every few seconds while they log: a restart keeps finished runs, lets waiting runs wait on, and resumes the ones that were queued, running or up under the same id, the finished tasks from the cache. A graceful stop detaches the running runs instead of cancelling them, so on Kubernetes their Jobs and services keep running while the server is down. SIGHUP reloads the entitlements only; the rest of the config needs a restart.

### Secrets

The machine that executes a task holds the secret-manager credentials and resolves secrets itself with the same code path a local run uses. Callers send references only. Values live in memory or a 0700 tmpfs for the task's duration and are removed on every exit path; logs are redacted before they leave the executing side. Because the server plans remote runs with the credentials in place, ids of tasks with `cache: true` secrets are known without anything crossing the wire but a salted digest.

## Published build files

The server holds the build file; a run names a published build file and the tasks to execute, it does not bring task definitions. So an agent that may run work cannot change what a task does, and what needs a second person's approval is decided by the access mode of the account, which the operator sets (see Approvals).

- A **bundle** is the entry file and every file it includes, as text (200 files, 1 MiB), published with `POST /v1/definitions`. `builds: run | propose | publish` on an entitlement is a separate permission from `accounts`, so who defines work and who runs it differ by configuration (CI on main publishes, agents run). A bundle has no name (see the version below), so the config never lists build files. A bundle whose secrets name an account the publisher does not `use` is a proposal even for `publish`, approved by a publisher who uses those accounts.
- The **version** is the sha-256 of the bundle (entry and every path with the hash of its content, paths sorted), computed identically by server and client. The hash is the only name a version has (ADR-0012): there is no `latest` and no lineage, a run names the hash. Versions are immutable and kept on disk; publishing the same files again changes nothing. A publish carries **annotations** outside of the hash (`path`, `repo`, `commit`, `machine`, `user`, filled in by `remote publish` with `dirty=true` when a file of the bundle differs from the commit, or any key), kept from the first publish and filterable in `GET /v1/definitions?key=value` and `remote versions --filter`, so versions can be found and cleaned up without a name.
- A bundle is read on publish in a directory of its own, so a build file that does not load, includes something outside of the bundle or an unpinned or local git include is refused then. The hash can only vouch for what is inside the bundle.
- Local, unpublished build files are not run on a server: a developer who wants to try a change publishes it. The change gets a hash of its own, so runs pinned to another hash are not affected.
- Limit: pinning the commands does not pin the code they run. `npm test` still executes the files a run brings, so production accounts stay on `source: ref` and behind `request`, and new versions of a build file get approved (see Approvals).

## Source files and sandboxes

**Upload (built).** A run from `source: upload` names a **snapshot**: the hash of a manifest of paths, content digests and modes. The client announces the manifest (`POST /v1/sources`), the server answers which digests it lacks, the client sends those (`PUT /v1/sources/blobs/<sha256>`), and a run is accepted only for a complete snapshot. So a second run after one edited file moves that file only, and an unchanged tree moves nothing.

- Which files: the published version lists, per task, the `src` patterns, mounts, `deps` and `needs` (`inputs`), relative to the bundle root, so a client computes the set from the tasks it asks for without planning the build file itself (the laptop does not plan under v2).
- Content is kept per caller and never shared between callers: a shared store would answer "I have this file" to anybody and show what others work on.
- Files that look like credentials (`.env`, `.npmrc`, keys, `.git/`, `.ssh/`, `.aws/`) are refused even when a `src` pattern reaches them. Secrets go through secret providers; there is no override.
- Limits are part of the API from the start: 20,000 files, 32 MiB per file, 1 GiB per tree, 4 GiB per caller, nothing evicted on its own.
- Not built: the client that walks the tree and sends the delta, `ref` plus a delta for tracked files, and the matcher with `!` exclusions on the Kubernetes upload path (a `// TODO` in `src/kubernetes/volumes.ts`).

**Sandbox (ADR-0011; on a host and on Kubernetes: create, list, get, delete, fetch, runs, files and push are built, and the agent clients).** A sandbox is a caller's own checkout on the server, which runs published tasks. It is for an agent with no machine and for a person whose laptop should not build, not for production.

- **Create** (`POST /v1/sandboxes { repo, ref }`) resolves the ref to a commit and fetches it with the read credential of the operator's `sources`, like a ref run. It is a fetch, not a run: no container and no slot of the run limits. An entitlement grants sandboxes in its `sandboxes` list, one entry per repository (`host/path` pattern), each with a type per branch pattern (Pascal, 2026-10-14): `pull` lets a caller start a sandbox from a matching branch, and `push` also lets it push to one. A create names a branch, never a tag or a commit, and the server pins it to its commit. The entries of all of the caller's entitlements whose `repo` covers the repository count, and where several patterns match a branch the higher type wins. An entry's branches never apply to another repository. The operator's `sources` still have to cover the repository, since they hold the server's credentials. A sandbox belongs to its caller (`404` for anybody else), stays until it is deleted (no TTL, nothing evicted), and counts against `sandboxes.limits` (count and bytes per caller, a total).
- **Files.** Two ways in. The first is typed endpoints for clients without tools of their own (MCP): `tree`, `files` (`offset`/`limit`, numbered lines), `search` (ripgrep's parameters), `edits` (atomic batches of `replace` with `old_string`/`new_string`, `write`, `delete`, `move`, and `patch` as a git diff or an `apply_patch` body), and `changes` (summary, diff or patch against the base commit). The second is a raw surface for harnesses that bring their own tools and only swap the backend (pi's tool operations): read and write bytes, and stat. Every list, read and search is capped, with a total and a cursor. No symbolic link is followed, `.git/` and the upload deny list are never read or written, and edits while a run holds the sandbox are `409`.
- **Runs** name `source: { type: sandbox, id }`. The published, pinned build file runs: its files are read from the run's private directory with the sandbox as their directory, so the sandbox's own `.hammerkit.yaml` is just a file. Rules for these runs:
  - One run per sandbox at a time.
  - Container runtimes only, unless the operator lists `local` in `sandboxes.runtimes`. Its default is `docker` when `runtimes` lists it and nothing otherwise, so a server with `runtimes: [local]` starts as before and refuses runs on sandboxes.
  - The sandbox's content is written by the caller, for the engine as much as for the file API. Every path a run derives from it (`src`, `mounts`, `generates`, exported outputs, Kubernetes `subPath`s) is resolved without following a symbolic link in any component, and the run fails if one is found; alternatively only the sandbox root is bound and links resolve inside the container. The git dir is never inside anything a task can mount (on Kubernetes it is a volume of its own), and git runs on a sandbox with `core.hooksPath=/dev/null`.
  - An `env:` secret is read by a sandbox run only when `sandboxes.env.allow` lists its variable (empty by default), as accounts need `source: sandbox`.
  - The cache namespace is per owner.
  - The run records the base commit and the git tree of the sandbox's files when it was submitted, which together name the diff it started from, and logs the tree again when it starts.
- **Accounts** are used by sandbox runs only when their `source` lists `sandbox`; an account without `source` takes `ref` and `upload`, not `sandbox`.
- **Shell.** A shell is a published task whose last command is `sh -c`, run with [arguments](../task-arguments/spec.md) (`options.args`). A run passes no arguments when its task, a dependency or a needed service reads a secret or a credential from the server's environment (FR-008 there), so a shell runs without any account, nor next to one. Its network is capped by the lower of `runs.network` and `sandboxes.network` ([network limits](../task-network/spec.md)).
- **Clients** (built): `hammerkit remote mcp` (stdio, under `remote` so a task named `mcp` keeps running with `hammerkit mcp`) serves the typed endpoints, a shell (the shell task with the command as its argument), published tasks with their results and logs, and `changes` as MCP tools. A pi extension (hammerkit is a pi package) and an opencode plugin register those harnesses' own tools under their own names and parameters with the sandbox as the backend. All three resolve paths against the harness's working directory as the sandbox root, and send a token of the agent's identity (`HAMMERKIT_TOKEN_COMMAND`, `HAMMERKIT_TOKEN`, or a stored login) only to the registered server URL. A command runs as a task, so commands run one at a time with no input, no variables of the agent and nothing but the files kept between them.
- **Work out**: a patch from `changes` that the caller turns into a branch, or `POST /v1/sandboxes/<id>/push { branch, message }` to a branch with type `push` in an entitlement's `sandboxes` entry for the sandbox's repository (`agent/**`). The entitlement decides who may push where (Pascal, 2026-10-14). The push uses the source's `secret`, the one credential it reads with too (Pascal, 2026-10-14): the server's service account on that host, not a caller's, and a source without `secret` can't be pushed to. Git runs without the server's own git config, credential helpers or SSH agent, so a push never uses a credential the server happens to have. On Kubernetes the server resolves the credential and never trusts what a pod in the caller's namespace reports about the commit. Pushed branches run the repository's CI on unreviewed code, so operators keep the push patterns out of CI that holds secrets. **Work in**: the `patch` edit, so a laptop's uncommitted work needs no second upload path.
- **Storage** is one interface (create, attach to a run, files, usage, push, delete) with two implementations. On a host it is a directory. On Kubernetes it is a PVC in the caller's namespace, mounted only while a task or a short file-operation pod runs, so an idle sandbox costs storage only, and a `ResourceQuota` on storage is the quota.
- **Built on a host** (implementation notes, defaults where this spec left a detail open):
  - `POST /v1/sandboxes { repo, ref }` answers `201` once the shallow fetch is done; `GET /v1/sandboxes` lists the caller's with `limits` and `used`; `POST /v1/sandboxes/<id>/fetch { ref }` moves a sandbox only while it has no changes (`git` tree of its files equal to the commit's; what `.gitignore` leaves out does not count) and no run holds it, else `409`; `DELETE` cancels its runs, waits for them and removes it.
  - A run holds its sandbox from submit until it is over, waiting for approval and queued included; a second run on it waits in the queue. Fetch (and later edits) are `409` meanwhile.
  - Limits: `sandboxes.limits.count` (default 5) and `.bytes` (default 20Gi) per caller and `sandboxes.total` (default 500Gi), `413` per caller and `507` for the total; a create that turns out over the limit is removed. Bytes are measured after a fetch and after each run; a caller over their bytes gets `413` for runs on sandboxes until they delete one.
  - The git data of a sandbox lives next to its files, not in them, and every git command names its git directory and work tree without hooks or a file system monitor: tasks write to the files, and git runs as the server's user.
  - A run on a sandbox needs the repository and the branch of the sandbox in the `sandboxes` of an entitlement again at submit. `sandboxes.network` (written as a task's `network`, default `none`; `local` in `sandboxes.runtimes` needs `open`) is the network ceiling of its tasks and services; it is combined with `runs.network` once that is built.
  - Files (built on a host): `GET tree` lists what git sees (committed or untracked, not what `.gitignore` leaves out), a level at a time or by `glob`; `GET files/<path>` answers numbered lines (`offset`, `limit`, 2,000 lines or 256 KiB) with the file's `sha256`, `?raw` its bytes (`ETag`), `?stat` and `HEAD` what it is; `PUT files/<path>` writes bytes (`If-Match`, 32 MiB). `POST search` runs ripgrep (`rg` on the server's `PATH`) with `.gitignore` honoured and answers its error text. `POST edits` plans a batch in memory and writes it all or not at all, `412` for a stale `ifHash`, `422` naming the op; a `patch` takes `ifHash` as a map from path to sha256 of each file it reads (at most 1000, a path the patch does not read is `422`), checked before any file of the batch changes; it takes a git diff (text only, no links or submodules; a hunk moves to the nearest exact match, as `git apply` does) or an `apply_patch` body (lines found exactly, then without trailing, then without surrounding whitespace). `GET changes` is a summary, a diff or a `format-patch` patch for `git am`; it leaves out hammerkit's run state (a `.hammerkit/` directory at any depth, B2 of the validation). Every file endpoint needs the repository and the branch of the sandbox in the `sandboxes` of an entitlement again. Edits and `PUT` count against the owner's bytes.
  - Reading one file (`files/<path>`, `HEAD`) works while a run holds the sandbox: it is opened without following a link and checked to be the file in the sandbox (by its descriptor on Linux, by path and inode elsewhere). `tree`, `search` and `changes` walk the files with git and ripgrep, which would follow a directory a task swaps for a link while they read, so they are `409` while a run holds the sandbox, like edits and `PUT`. They also wait for a batch of edits to finish.
  - Push (built on a host): commits what `changes` shows (deny list and `.hammerkit/` run state left out) on top of the sandbox's commit, as the caller (`name` and `email` of the token, else `<sub>@<issuer host>`, author and committer), and pushes it with the `secret` of the source (the account it reads with, reserved; a repository read without one is not pushed to, `403`). The push's git gets that token and nothing else: no global or system config, `credential.helper` emptied, no `HOME` (`.netrc`) or ssh agent, so it never falls back to the server user's identity. A message with `Signed-off-by`, `Reviewed-by`, `Acked-by` or `Tested-by` is `400`; an `email` the token marks `email_verified: false` is not used. Branch parts that start with `.` or `-`, or end with `.` or `.lock`, are `400`. The branch is recorded as the sandbox's as soon as the remote has it (also when the push failed late but the remote shows the commit), before the sandbox moves to it; the provider's error text goes to the server log only. The branch has to match a `push` pattern of the caller's `sandboxes` entries for the repository (`403`, patterns of other repositories never count) and be new, or one this sandbox pushed and still at the commit it pushed (`409` else); the server reads it with the read credential, then pushes with `--force-with-lease=<branch>:<expected or nothing>` so a branch created or moved in between is refused by the remote (`409`), and a branch it pushed only moves forward (a sandbox fetched elsewhere since is `409`). Afterwards the sandbox is at the pushed commit and `ref` is the branch, so `changes` shows what is not pushed yet; `pushed` in the record keeps the last commit per branch. Like edits: under the sandbox's lock, `409` while a run holds it, and the caller still needs the repository and the sandbox's branch. No pull request is opened.
  - Engine: `createParseContext(file, environment, { directory: { read, work } })` reads build files below `read` and works below `work`.
  - The files are written by tasks and by whoever pushed the commit, so nothing on the server trusts them. Every `src`, mount and output of a run has to stay inside the files with no symbolic link on the way, checked when the run starts and again before each container is made, outputs are copied and cached outputs are restored (the check is #97's, shared with ref runs). The run's process starts in the run's private directory, not in the files. Files a task made unreadable are made readable again before they are measured, read for the tree or deleted, and what a container left as another user is given back through a short container; the docker volumes of a sandbox run's outputs are labelled with its files, counted against its bytes and removed with it.
  - `sandboxes.runtimes` defaults to `docker` when the server runs containers and to nothing on a server with only `runtimes: [local]`, which then starts as before and refuses runs on sandboxes. `env:` secrets of sandbox runs read only `sandboxes.env.allow`, nothing by default. A run that waited for an approval fails when the tree of the files is no longer the one it was approved with; approvers see whether the files hold changes.
- **Built on Kubernetes** (`KubernetesSandboxStorage`; defaults where this spec left a detail open):
  - Two claims per sandbox (`ReadWriteOnce`, `backend.sandboxes.size` each, default 4Gi) in the caller's namespace, annotated with the id and owner and labelled with the server (a hash of its namespace prefix and namespace): `hammerkit-sandbox-<hash of the id>` holds the files in `files/`, which tasks mount; `…-git` holds the git data and `incoming`, which only the pod of the files mounts (at `/claim`, with the files at `/claim/<id>/files`, so the host code runs unchanged). A link a task makes leads at most to the root of the files' claim (found in review: with one claim, a `src -> ..` link had kubelet mount the git data and the hooks path into a task).
  - On start the server lists the claims of sandboxes in the namespaces it made (`hammerkit.dev/managed`; one it has no rights in is passed over). Its own claims (its label, in the namespace their owner has) without a record are deleted once an hour old; others, and their records, are left alone.
  - The pod of the files carries `hammerkit.dev/network: limited`, as the pods of limited items do, so the default policies of the caller's namespace leave it out and its own deny-all policy is all it gets. Requests to it run one at a time per sandbox, as on a host, so the objects a `state` prunes never meet a request that needs them; a push holds the sandbox from the commit until it is pushed.
  - Fetch: the server fetches the commit with the `sources` credential into a staging repository and streams it into the claim through the sandbox's pod, which fetches from it into the sandbox's git data and checks it out. The credential never enters the caller's namespace. (The work item said "a fetch pod"; it is the same pod as the file operations.)
  - Push: the pod commits the changes (`commit`), the server copies the objects and `shallow` of the git data (nothing that configures git, no `objects/info`) into a staging repository, checks that the commit has one parent and changes nothing of the deny list, checks ancestry, pushes with the lease and the write credential, and the pod then moves the sandbox to the commit (`move`).
  - File operations, state and usage run in one pod per sandbox of `backend.sandboxes.image` (default `no0dles/hammerkit:<version>`, which now ships git and ripgrep), through `hammerkit server-sandbox <dir>` under `timeout` of the server's wait: one JSON request on stdin, the answer on stdout, executed by the host implementation on the claims. So path rules, the deny list, the link checks and git outside the files are the same code. The pod has no token, no service links and no network (a deny-all `NetworkPolicy` on its label), runs on the first pool with `RuntimeDefault` seccomp, no privilege escalation, a read-only root, capabilities `CHOWN`, `DAC_OVERRIDE` and `FOWNER` only and `backend.sandboxes.resources`, stays while requests come or a run works and `backend.sandboxes.idle` (default 1m) after the last, and ends on its own after 6 hours if the server is gone (the server replaces one older than 5 hours when nothing uses it). `hammerkit server-sandbox` loads only the code of sandboxes, not the CLI (index.ts): the whole CLI takes 0.8 s to load on a laptop, for every request, and a warm read of one file took 4 to 5 s on GKE. Files it writes are world-writable (umask 0): tasks run as their image's user. Needs Kubernetes 1.30 (`v5.channel.k8s.io`).
  - Reads and writes over exec hold back on a slow reader or a busy connection instead of buffering in the server.
  - A run gets a copy of the files in its directory (tar out of the pod) for the engine to plan and hash with. The pod of the files stays until the run ended (`SandboxAttachment.release`), so the run's pods find the claim on its node (found on GKE Autopilot: taking the pod down moved the disk to the Job's node and back for every call, 6 to 12 s each way, 18 to 57 s for an `echo hi`). The run's Jobs (and service Deployments) mount the files' claim at the paths of their `src` and `mounts` below the run's directory, read-write, with `subPath` below `files/`; sources elsewhere and outputs stay on the task's own claim. A source missing from the copy is not mounted (Kubernetes would make a directory of it), and one that goes through a link in the copy is refused.
  - Pods that mount a sandbox carry `hammerkit.dev/sandbox: <hash>` and a required pod affinity to that label on `kubernetes.io/hostname`: a `ReadWriteOnce` claim works for several pods on one node only. So the tasks of a sandbox run share the node of the pod of the files, on the first pool; a task on another pool (a local task whose `toolImage` is on a later pool) fails with that reason instead of never being scheduled. While a run holds the sandbox the server looks at its pods every 3 s: one that is `Unschedulable` for 10 s (no room on that node, which a cluster such as Autopilot can not grow for a pod tied to it) makes the server take the pod of the files down after the requests under way, so the run's pod has only its own label to follow and the disk moves to it, as before; the next request starts the pod of the files next to it. The pod of the files is deleted with `propagationPolicy: Orphan` then, so the egress proxies it owns stay for the run (specs/task-network: a task's proxy on a sandbox outlives its run, and goes with the pod of the files).
  - While a run holds the sandbox, reading one file works, as on a host: the pod of the files is there.
  - Quota: with `backend.sandboxes.storageClass` (which may not be the class of tasks' claims), a `ResourceQuota` `hammerkit-sandboxes` on that class in each caller's namespace with `requests.storage` of twice `sandboxes.limits.bytes` and `persistentvolumeclaims` of twice `sandboxes.limits.count`; a create over it is `413`. Without a class of their own, the registry's limits alone.

## Approvals

- A service account is given to a caller at one of two levels in the entitlements: `use` runs on it at once and approves the runs others request on it, `request` lets them ask for runs on it, which wait until somebody who may `use` it approves. `use` wins where both are given. The same shape serves a person who is not trusted with a key yet and an agent that proposes a deployment for a person to confirm.
- The accounts of a run are derived from the secrets in the pinned build file, so nothing in a request or in how a task is named or labelled changes them. (Found in review: earlier rules on task names and labels could be dodged by whoever may publish, and were removed; a task can not read a secret without its account.) The executor derives them again before it starts and the secret resolver refuses any other account.
- A requested run waits in `awaiting-approval`: an approver covers every account they `use`, never the one who asked, and the run is released when the approvals cover all waiting accounts (one person using all, or one per account). The accounts have one run-level expiry; a rejection by any covering approver, or the timeout, ends it as `rejected`. A request for an account nobody uses is refused at once. Waiting runs are limited. `GET /v1/approvals`, `POST /v1/approvals/<id>/approve|reject`; the decision is an event of the run. A caller only sees and decides what they use.
- Approvers read the published build files, so they can read what they approve. A run that waits shows its `plan`: per task the commands, image, secrets, mounts and accounts as the engine reads them (`remote show <run>`).
- Build file changes get the same treatment: `builds: propose` is the lower level of `publish`. A bundle from a caller who may only propose, or who lacks `use` on an account it names, is read like a publish and kept as a **proposal** (on disk like runs, expiring with the same timeout, if one is set, and the same limit; a restart takes it back), not as a version: it can not run. A publisher who uses the missing accounts, not the proposer, approves it, and only then it is published (proposer as `publishedBy`, approver as `approvedBy`). `GET /v1/proposals`, `/v1/proposals/<hash>[/files]`, `POST .../approve|reject`. A caller sees the proposals they made, and publishers see all. Whoever decides reads the whole version (plan and files, `remote show`), there is no diff against an earlier one. A proposal may not include from git (the server would fetch before anybody approved), and a rejection starts a cooldown for the proposer and the version.
- A published version can be **yanked** by a publisher or whoever uses an account of the version, with a reason: runs of it are refused at submit and again before they start, and `unyank` (publishers) lets it go on. Without names it is the only way to stop a version.
- What an approved version does not cover: the code its commands run (see the limit above).
- This is meant to be the mechanism the secrets design reuses for the step-up approval of `reveal`: an approval is a decision by a different identity on one pinned request.

## Placement and the runner

- `platform: { os, arch }` and `resources` on a task select the pool or machine; unconstrained tasks use the backend's default.
- `runner: <name>` on a task (or as a build-file default) says where it must run. The name is resolved through the host config; unknown name is an error, never a local run.
- Precedence of the location, highest first: `--on <name>` / `--local`, `HAMMERKIT_ON`, the task's `runner:`, `run.on` in the host config, `local`.
- No silent fallback to local when a server is unknown or unreachable.
- One invocation resolves to one server. A dependency naming a different runner is a plan-time error.
- Kubernetes mode: a local task runs in the pool's `toolImage`; macOS is not a Kubernetes node platform (built, see Deployment modes).
- Cache identity uses the platform the task runs on.

## Host config and the `remote` commands

`~/.hammerkit/config.yaml` (overridable with `HAMMERKIT_CONFIG`) is host-level and never part of a project:

```yaml
servers:
  mac-mini: { url: https://mac-mini.corp, issuer: https://idp.corp }
run:
  on: local          # local | auto | <server name>
```

```bash
hammerkit remote add <name> <url> --issuer <url>   # register; https only (http for localhost)
hammerkit remote list
hammerkit remote use <local|auto|name>             # default location
hammerkit remote remove <name>
hammerkit remote login <name>                      # phase B1, OAuth sign-in
hammerkit remote accounts [name]                   # phase B1, service accounts assigned to me
hammerkit remote publish [server]                  # phase B1, publish the build file as a bundle, prints its hash
hammerkit remote approvals [server]                # phase B1, runs waiting for my approval
hammerkit remote versions [server] [--filter k=v]  # published versions with their annotations
hammerkit remote show <run|hash> [server]          # a run, a proposed or a published version in full
hammerkit remote approve|reject <run|hash> [server]
hammerkit remote yank|unyank <hash> [server]
hammerkit remote artifacts <run> [server] [--task <name>] [--path <path>] [--out <dir>]
```

`remote run` and `remote up` without `--build` run the version of the build file here. With no build file here they fail before contacting the server and say to run them in the checkout whose build file the server has, or to name a version with `--build` (`remote versions` lists them): the usual cause is a command started in the wrong folder.

Without `--ref` they run the branch checked out here, pinned to the commit checked out here (`--commit`), so a branch that moved since is refused. A detached checkout takes the one branch of `origin` (its remote-tracking refs, as the last fetch or push left them) or tag whose head is its commit, pinned the same way; with several or none it fails and names them. Names that look like a commit are left out (the server would take them for one), and a branch and a tag of the same name count as two. A run from the commit itself (`ref: <sha>`, which the server takes and fetches) is not the default: an account limited to some branches (`refs`) never runs for a commit, the run and its checks would not name a branch, and a fetch by commit needs a host that serves any reachable commit.

Registering a name again with another URL or issuer needs `--force`. `remote add` stores no credential. `remote login` checks the registered issuer against the server's discovery document, so `--issuer` is an assertion the server has to confirm before any identity provider is contacted. Login is the OAuth device grant with the client the server publishes; one short-lived access token is stored per server in `credentials.json` (mode 0600), bound to the URL and issuer, and no refresh token is kept (an OS keychain with refresh is a later option). The client, audience and scope a login asks for are pinned in the host config at the first login (or by `remote add`), a server that later offers others is refused, and the token is checked for issuer and audience before it is sent to the server, so a hostile server can't turn `remote login` into a device-code phish for another service.

## Outputs and reading them (phase B1)

A finished remote task yields a handle (`hk://<server>/<task>@<state key>`) in `run --summary-json`. Bytes stay on the backend. Reading is by command, with output limits so an LLM context is never flooded:

`hammerkit output ls | read | grep | glob | fetch | logs <handle>`

- `grep` and `glob` run on the backend (ripgrep) and return matches only.
- `fetch <handle> <glob> --to <dir>` is the only command that copies files locally, and only the selected ones.
- Reads are limited to declared outputs, `src` and logs of the handle, with path traversal rejected, and are checked against the caller.
- The same operations are exposed as MCP tools by `hammerkit remote mcp` (stdio first, streamable HTTP later). Today it serves a sandbox (see Sandbox); handles are not built.

### Outputs a run kept (`remote artifacts`)

A run that is over can hand out the outputs its tasks exported, so a caller reads a failed screenshot or report without printing it into the log.

- **What is kept.** The generates a build file exports: `export: true` of a task that completed, and `export: always` also of a task that failed; not those of a task that came from the cache (see Secrets). Nothing else: not the inherited generates of a task, nor its caches or volumes such as `node_modules`. This is what a run on a dev machine copies back. The worker archives each one through the task's runtime (local, Docker, and on Kubernetes the store pods before the placement is released) after the tasks ran and before the run is reported, and stores it as a gzipped tar whose entries are the paths in the project. Service runs keep none. Keeping never changes how a run ends.
- **Secrets.** A run in which any task or service reads a secret, or a variable of the server other than the plain ones (`PATH`, `HOME`, `CI` and the run's source, the reads of FR-008), keeps no outputs at all. Outputs are served as they are, without the masking of the log. A task that reads a credential can write it into a file that reaches its own outputs or, through a shared directory, those of another task of the run, so leaving out only the tasks that read one is not enough. The run's log says `keeps no outputs: <task> reads <what>: …`, and the listing gives that reason.
- **Cache.** A task that completed from the cache keeps none of its outputs, and the listing says so for each one (left). The cache is shared by the runs of the server, and its key holds no value of a secret: what an entry holds may be what a run that read a secret wrote.
- **Local tasks on a host.** On a server whose backend is `host` and whose `runtimes` include `local`, no run keeps outputs (the listing gives the reason, "this server runs local tasks as its own user"). Such a task runs as the user of the server and could write the store of the outputs, so the store is not read (nothing in it is served, archives from before included) and a sweep empties it. Whether to run local tasks there is the operator's decision (see the startup warning).
- **Who.** The same callers who may read the run's log: the caller who started it, the ones who approve with its accounts, and `observe`. Others get 404, as for the log. Anything a task keeps it could have printed to the log they already read. Every download is logged with the caller, the run and the output.
- **When and how long.** Once the run is over (409 before). `runs.artifacts.keep` (`1d`) after it ended, and never longer than the registry remembers the run (`runs.keep`). `runs.artifacts.maxBytes` (`256Mi`) per run: an output that would pass it is left out with the reason, as the archive is written (its stream stops there) and as its content is unpacked. An output of more than 10000 entries is left out too. `runs.artifacts.total` (`10Gi`) over all runs: the oldest runs' outputs go first.
- **API.** `GET /v1/runs/<id>/artifacts` lists `{outputs: [{id, task, path, bytes}], left: [{task, path, reason}], expiresAt?, reason?}`; `GET /v1/runs/<id>/artifacts/<n>` streams one output as `application/gzip`. The CLI checks that every path is in the project before it extracts.

## Security properties

- The only credential on a caller's machine is a short-lived OAuth token, audience-bound to the server.
- A project file cannot cause a server to be trusted or a destination to be chosen.
- A compromised caller gets only that identity's entitlement; a compromised policy layer can grant only accounts the backend is configured to honour.
- Backends hold least-privilege, short-lived provider credentials; one backend serves one trust level (agents on one, release on another).
- Build code is trusted; third-party code inside tasks (install scripts) is why secrets go only to tasks that need them, which the plan of a version (the accounts per task) makes visible to the people who approve it.

## Phases

| Phase | Content |
|---|---|
| A | Secret providers and per-task service accounts, local only (separate spec). |
| B0 | This foundation: ADR-0009, this spec, the host config and `remote add / list / use / remove`. |
| C | MCP/Open WebUI front end, detached-run polish, high-availability store, routing across several servers, more backends. |

## Open questions

- The command that hosts the server is `hammerkit server` (a top-level `hammerkit serve` would shadow a documented task example). Open for Pascal to rename before the release.
- The discovery document format served by a server for `remote add`.
- Which CI platforms are supported first (GitHub Actions OIDC, then GitLab).
