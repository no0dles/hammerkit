import { defineConfig } from 'vitest/config'

// One config, two modes selected by `--mode`:
//   vitest run                    -> fast unit suite only, no Docker/k8s required
//   vitest run --mode integration -> the ENTIRE suite: the fast unit specs PLUS the
//                                     slow container/k8s/service suites and the heavy
//                                     specs (docker/package, program).
// These used to be two files. The only real differences are include/exclude, the
// timeout, and the forks pool + pre-run cleanup — small enough to express as a
// `mode` branch, which keeps CI's split unit/integration jobs intact. Integration
// mode is a superset of unit mode. In CI the ubuntu jobs run the whole suite in three
// parts (see test:docker and test:kubernetes in .hammerkit.test.yaml): the unit specs in
// unit mode, the docker and the cluster specs in integration mode; CI keeps the three
// lcov reports as artifacts. The windows job's unit-mode run is not uploaded.
export default defineConfig(({ mode }) => {
  const integration = mode === 'integration'
  return {
    test: {
      globals: true,
      environment: 'node',
      // Native runners finish each unit spec well under a minute, so a short
      // default surfaces a genuine hang quickly. Slow CI runners raise it via
      // HAMMERKIT_TEST_TIMEOUT: the integration jobs, and the windows unit job, where
      // the specs that start run processes compete for a few cores.
      testTimeout: Number(process.env.HAMMERKIT_TEST_TIMEOUT) || (integration ? 120000 : 45000),
      // Integration beforeAll/afterAll hooks provision real infra (e.g. a docker
      // registry container in docker-package-registry.spec.ts) — just as slow as the
      // tests themselves. Vitest's 10s hook default is far too tight for an emulated
      // colima daemon, so give hooks the same generous budget as integration tests.
      hookTimeout: integration ? Number(process.env.HAMMERKIT_TEST_TIMEOUT) || 120000 : 10000,
      // Integration mode runs every spec (unit + container/k8s + heavy specs) so its
      // lcov is a complete coverage report. Unit mode runs only the fast specs: it
      // excludes precisely the docker/k8s/heavy specs the integration-only path adds.
      include: ['src/**/*.spec.ts'],
      exclude: integration
        ? ['**/node_modules/**']
        : ['**/node_modules/**', 'src/testing/integration/**', 'src/docker/package.spec.ts', 'src/program.spec.ts'],
      // Integration only: remove leftover containers/namespaces from a prior
      // (possibly interrupted) run before starting, never those of a run still going — see the header of
      // src/testing/integration-clean.ts — and cap parallelism to 2 forks, since the
      // CI runner shares one docker daemon and one k8s cluster.
      ...(integration
        ? {
            globalSetup: ['./src/testing/integration-clean.ts'],
            pool: 'forks',
            poolOptions: { forks: { maxForks: 2, minForks: 1 } },
          }
        : {}),
      reporters: process.env.GITHUB_ACTIONS ? ['default', 'github-actions'] : ['default'],
      coverage: {
        // istanbul (not v8) keeps the line/branch numbers comparable to the old
        // ts-jest report and produces the lcov that CI keeps as an artifact.
        provider: 'istanbul',
        enabled: true,
        include: ['src/**'],
        // Exclude test-only code: the integration harness, spec/declaration files,
        // and src/index.ts (the bin entry just wires runProgram(process.argv)).
        exclude: ['src/testing/**', 'src/index.ts', '**/*.spec.ts', '**/*.d.ts'],
        reporter: integration ? ['lcov'] : ['json', 'html', 'lcov'],
        // CI passes a directory per part of the suite (coverage/docker-unit,
        // coverage/docker, coverage/kubernetes), whose lcov reports CI keeps as artifacts;
        // the windows job writes here and is not uploaded.
        reportsDirectory: 'coverage',
      },
    },
  }
})
