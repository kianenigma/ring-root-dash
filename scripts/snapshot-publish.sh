#!/usr/bin/env bash
# Merge collected snapshot rows into the `data` branch, which always holds exactly ONE
# commit: each run builds a fresh parentless commit from the pruned store and
# force-pushes it with --force-with-lease against the tip it started from.
#
#   scripts/snapshot-publish.sh <rows.ndjson>
#
# Must run inside a clone of the repo with push rights (in Actions: the checkout's
# persisted GITHUB_TOKEN with `contents: write`). Each attempt starts from the
# *current* remote tip and re-ingests the rows (idempotent). If someone else moved the
# branch in between, the lease rejects the push and the attempt is redone on top of
# their tip, so their rows are never lost.
#
# Env:
#   DATA_BRANCH              branch to write (default: data)
#   DATA_DIR                 scratch dir for the branch files (default: $RUNNER_TEMP/data-branch or ./.data-branch)
#   MAX_ATTEMPTS             push attempts (default: 6)
#   SNAPSHOT_RETENTION_DAYS  days of rows to keep (default: 30)
#   SNAPSHOT_MAX_BYTES       fail instead of pushing a store larger than this (default: 5 MiB)
# Writes the final directory to $GITHUB_OUTPUT as `dir=` and a size table to
# $GITHUB_STEP_SUMMARY when those are set.
set -euo pipefail

ROWS="${1:?usage: snapshot-publish.sh <rows.ndjson>}"
ROWS="$(cd "$(dirname "$ROWS")" && pwd)/$(basename "$ROWS")"
BRANCH="${DATA_BRANCH:-data}"
DIR="${DATA_DIR:-${RUNNER_TEMP:-$PWD}/.data-branch}"
REPORT="$DIR.report"
MAX_ATTEMPTS="${MAX_ATTEMPTS:-6}"
REPO_ROOT="$(git rev-parse --show-toplevel)"
GIT_DIR_ABS="$(git rev-parse --absolute-git-dir)"
NROWS="$(grep -c . "$ROWS" || true)"
[ "$NROWS" -gt 0 ] || { echo "no rows in $ROWS" >&2; exit 1; }

git config user.name  >/dev/null 2>&1 || git config user.name  "github-actions[bot]"
git config user.email >/dev/null 2>&1 || git config user.email "41898282+github-actions[bot]@users.noreply.github.com"

summary() { [ -n "${GITHUB_STEP_SUMMARY:-}" ] && { cat "$REPORT/summary.md"; echo; echo "$1"; } >> "$GITHUB_STEP_SUMMARY"; return 0; }

for attempt in $(seq 1 "$MAX_ATTEMPTS"); do
  # 1. The tip this attempt starts from ("" = the branch doesn't exist yet).
  TIP=""
  set +e
  git ls-remote --exit-code --heads origin "$BRANCH" >/dev/null 2>&1
  rc=$?
  set -e
  if [ "$rc" -eq 0 ]; then
    git fetch --quiet --depth=1 origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
    TIP="$(git rev-parse "refs/remotes/origin/$BRANCH")"
  elif [ "$rc" -ne 2 ]; then
    echo "cannot reach origin (ls-remote exit $rc)" >&2
    [ "$attempt" -lt "$MAX_ATTEMPTS" ] && { sleep $(( attempt * 5 )); continue; }
    exit 1
  else
    echo "branch '$BRANCH' does not exist yet; creating it"
  fi

  # 2. Its files, plus the new rows, with retention applied. Fails loudly (and nothing
  #    is pushed) on an invalid row or when the store would exceed SNAPSHOT_MAX_BYTES.
  rm -rf "$DIR" "$REPORT"
  mkdir -p "$DIR"
  [ -n "$TIP" ] && git archive "$TIP" | tar -x -C "$DIR"
  node "$REPO_ROOT/scripts/snapshot.mjs" --ingest "$ROWS" --out "$DIR/snapshots" --report-dir "$REPORT"
  cp "$REPORT/README.md" "$DIR/README.md"

  # 3. Tree of exactly those files, in a throwaway index.
  IDX="$(mktemp -u "${TMPDIR:-/tmp}/snapshot-index.XXXXXX")"
  GIT_INDEX_FILE="$IDX" git --git-dir="$GIT_DIR_ABS" --work-tree="$DIR" -C "$DIR" add -A -f .
  TREE="$(GIT_INDEX_FILE="$IDX" git --git-dir="$GIT_DIR_ABS" write-tree)"
  rm -f "$IDX"
  if [ -n "$TIP" ] && [ "$TREE" = "$(git rev-parse "$TIP^{tree}")" ]; then
    echo "data branch already has these rows; nothing to push"
    summary "Result: unchanged (the data branch already had these rows)."
    break
  fi

  # 4. One parentless commit replaces the branch; the lease makes it a compare-and-swap.
  COMMIT="$(git commit-tree "$TREE" -F "$REPORT/message.txt")"
  if git push --quiet --force-with-lease="refs/heads/$BRANCH:$TIP" origin "$COMMIT:refs/heads/$BRANCH"; then
    echo "replaced $BRANCH with single commit ${COMMIT:0:12} ($NROWS incoming row(s), attempt $attempt)"
    head -1 "$REPORT/message.txt"
    summary "Result: pushed \`${COMMIT:0:12}\` (attempt $attempt), replacing ${TIP:+\`${TIP:0:12}\`}${TIP:-nothing}."
    break
  fi
  if [ "$attempt" -eq "$MAX_ATTEMPTS" ]; then
    echo "giving up after $MAX_ATTEMPTS push attempts" >&2
    exit 1
  fi
  delay=$(( attempt * 5 + RANDOM % 7 ))
  echo "push rejected (attempt $attempt; the branch moved); retrying from the new remote tip in ${delay}s"
  sleep "$delay"
done

if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "dir=$DIR" >> "$GITHUB_OUTPUT"; fi
