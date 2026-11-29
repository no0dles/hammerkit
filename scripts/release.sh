#!/bin/sh
# The release tasks of .hammerkit.release.yaml, run by a hammerkit server on the
# commit of a run (see .github/workflows/release.yaml). The config is
# .releaserc.json; the tasks are:
#   version  prints `next version: X.Y.Z`, or `next version: none`, and changes nothing
#   minor    releases a vX.Y.0 (a major or a minor), refused for any other version
#   patch    releases a patch or a prerelease, refused for a vX.Y.0
# The server sets RUN_REF and RUN_COMMIT (from HAMMERKIT_RUN_REF and
# HAMMERKIT_RUN_COMMIT), and GITHUB_TOKEN is the token of the task's account. The
# token goes to git and to semantic-release through their environment only: it is
# never an argument, a URL or a line of output.
set -eu

mode=${1:?usage: release.sh version|minor|patch}
repo=https://github.com/no0dles/hammerkit.git
: "${RUN_REF:?the run names no branch}"
: "${RUN_COMMIT:?the run names no commit}"
: "${GITHUB_TOKEN:?the task has no token: its account is missing}"

# the release commit has the same author as the release commits before it
export GIT_AUTHOR_NAME='github-actions[bot]'
export GIT_AUTHOR_EMAIL='41898282+github-actions[bot]@users.noreply.github.com'
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME"
export GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
export GH_TOKEN="$GITHUB_TOKEN"
# the checkout belongs to the server, not to the user of this container
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0='*'

# Fetches from origin with the token, for this one command only. The checkout may
# be shallow or lack the tags the last release is read from, so the history comes
# first. Without an origin, the repository is cloned into this folder.
git_remote() {
  AUTH=$(printf 'x-access-token:%s' "$GITHUB_TOKEN" | base64 | tr -d '\n')
  GIT_CONFIG_COUNT=2 \
    GIT_CONFIG_KEY_1='http.https://github.com/.extraheader' \
    GIT_CONFIG_VALUE_1="AUTHORIZATION: basic $AUTH" \
    git "$@"
}

fetch_history() {
  if ! git rev-parse --git-dir >/dev/null 2>&1; then
    git init -q .
  fi
  if ! git remote get-url origin >/dev/null 2>&1; then
    git remote add origin "$repo"
  fi
  if [ "$(git rev-parse --is-shallow-repository)" = true ]; then
    git_remote fetch -q --tags --unshallow origin
  else
    git_remote fetch -q --tags origin
  fi
  # the branch the run names, at the commit it names: semantic-release pushes to the
  # branch it is on, so a detached checkout would not do
  git checkout -q -f -B "$RUN_REF" "$RUN_COMMIT"
}

# Dry run of semantic-release: sets NEXT to the version it would release, or to
# none. Its log goes to stderr, so the output of the task keeps one version line.
NEXT=none
plan_version() {
  out=$(semantic_release --dry-run 2>&1) || {
    printf '%s\n' "$out" >&2
    exit 1
  }
  printf '%s\n' "$out" >&2
  NEXT=$(printf '%s\n' "$out" | sed -n 's/.*next release version is \([0-9][0-9A-Za-z.+-]*\).*/\1/p' | tail -n 1)
  NEXT=${NEXT:-none}
}

semantic_release() {
  npx -y -p semantic-release@25 -p @semantic-release/changelog@7 -p @semantic-release/git@11 \
    -p @semantic-release/exec@7 semantic-release "$@"
}

fetch_history

case "$mode" in
  version)
    plan_version
    echo "next version: $NEXT"
    ;;
  minor | patch)
    plan_version
    # refuses before anything is pushed
    node scripts/release-guard.mjs "$mode" "$NEXT"
    echo "releasing $NEXT as $mode"
    semantic_release
    ;;
  *)
    echo "usage: release.sh version|minor|patch" >&2
    exit 2
    ;;
esac
