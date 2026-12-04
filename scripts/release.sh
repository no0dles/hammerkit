#!/bin/sh
# The release tasks of .hammerkit.release.yaml, run by a hammerkit server on the
# commit of a run (see .github/workflows/release.yaml). The config is
# .releaserc.json, whose verifyReleaseCmd runs scripts/release-guard.mjs with the
# version semantic-release computed. The tasks are:
#   version  prints `next version: X.Y.Z`, or `next version: none` when there is no
#            release, and changes nothing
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

# read by scripts/release-guard.mjs, through .releaserc.json
export RELEASE_MODE="$mode"
work=$(mktemp -d)
version_file=$(mktemp)
trap 'rm -rf "$work" "$version_file"' EXIT
export RELEASE_VERSION_FILE="$version_file"

# the release commit has the same author as the release commits before it
export GIT_AUTHOR_NAME='github-actions[bot]'
export GIT_AUTHOR_EMAIL='41898282+github-actions[bot]@users.noreply.github.com'
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME"
export GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
export GH_TOKEN="$GITHUB_TOKEN"
# git may read and write the clone made below: the checkout of the server is
# mounted read-only, so nothing here writes into it
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0='*'

# Runs git with the token for this one command only. The clone needs it to read
# the repository, so it is a command of its own, not a line in a config file.
git_remote() {
  AUTH=$(printf 'x-access-token:%s' "$GITHUB_TOKEN" | base64 | tr -d '\n')
  GIT_CONFIG_COUNT=2 \
    GIT_CONFIG_KEY_1='http.https://github.com/.extraheader' \
    GIT_CONFIG_VALUE_1="AUTHORIZATION: basic $AUTH" \
    git "$@"
}

# Clones the whole history with its tags into a folder of this run, outside the
# checkout: the last release is read from the tags, and semantic-release writes
# package.json, CHANGELOG.md, the release commit and the tag into the clone.
fetch_history() {
  git_remote clone -q --no-checkout "$repo" "$work/repo"
  cd "$work/repo"
  # the branch the run names, at the commit it names: semantic-release pushes to the
  # branch it is on, so a detached checkout would not do
  git checkout -q -f -B "$RUN_REF" "$RUN_COMMIT"
}

# The versions are pinned: they run with the token in their environment.
semantic_release() {
  npx -y -p semantic-release@25.0.9 -p @semantic-release/changelog@7.0.0 -p @semantic-release/git@11.0.1 \
    -p @semantic-release/exec@7.1.0 semantic-release "$@"
}

# Runs semantic-release with the given options. Its log goes to stderr, so the
# output of the task keeps one version line. --no-ci is in every call: without it
# semantic-release dry-runs outside a CI, and the server's container is not one.
semantic_release_log() {
  log="$work/semantic-release.log"
  if ! semantic_release --no-ci "$@" >"$log" 2>&1; then
    cat "$log" >&2
    exit 1
  fi
  cat "$log" >&2
}

fetch_history

case "$mode" in
  version)
    semantic_release_log --dry-run
    if [ -s "$RELEASE_VERSION_FILE" ]; then
      cat "$RELEASE_VERSION_FILE"
    else
      echo "next version: none"
    fi
    ;;
  minor | patch)
    semantic_release_log
    # semantic-release's own line when it dry-runs (index.js:44 in 25.0.9)
    if grep -q 'running in dry-run mode' "$log"; then
      echo "semantic-release ran in dry-run mode: nothing was released" >&2
      exit 1
    fi
    if [ ! -s "$RELEASE_VERSION_FILE" ]; then
      echo "refused: there is no release to make" >&2
      exit 1
    fi
    ;;
  *)
    echo "usage: release.sh version|minor|patch" >&2
    exit 2
    ;;
esac
