#!/usr/bin/env bash
# send-migrations.sh: send SQL migration files to the Data Context CI connector.
#
# Usage: send-migrations.sh [--merged] [--base <ref>] [file.sql ...]
#
#   (default)    propose mode: attach the SQL to the Jira work item as a proposal.
#   --merged     append mode: add the SQL to the catalog (run this after the merge).
#   --base <ref> compare against this ref to find changed migration files.
#                Default: origin/main (with --merged: HEAD~1, because after a merge
#                origin/main already contains the change, so the diff would be empty).
#   file.sql     send exactly these files and skip the git diff.
#
# Required env:  DATA_CONTEXT_URL    the web trigger URL from the app's Connect tab
#                DATA_CONTEXT_TOKEN  the token from the same tab (never printed here)
# Optional env:  DATA_CONTEXT_GLOB       migration file glob, default 'migrations/*.sql'
#                DATA_CONTEXT_TITLE      title text to search for Jira keys, default last commit subject
#                DATA_CONTEXT_ISSUE_KEY  force the Jira key instead of reading it from branch or title
#
# The app finds the Jira key in the branch name first, then in the title, so name
# branches like PLAT-123-short-description.

set -euo pipefail

usage() {
  sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'
}

mode="propose"
base=""
files=()

while [ $# -gt 0 ]; do
  case "$1" in
    --merged) mode="append"; shift ;;
    --base)
      [ $# -ge 2 ] || { echo "send-migrations: --base needs a ref" >&2; exit 2; }
      base="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    --) shift; files+=("$@"); break ;;
    -*) echo "send-migrations: unknown option $1" >&2; usage >&2; exit 2 ;;
    *) files+=("$1"); shift ;;
  esac
done

# Required settings, checked before anything else.
# The token is never printed: this script never runs with `set -x`, and curl gets the header from a file.
if [ -z "${DATA_CONTEXT_URL:-}" ]; then
  echo "send-migrations: set DATA_CONTEXT_URL (the web trigger URL from the Connect tab)." >&2
  exit 2
fi
if [ -z "${DATA_CONTEXT_TOKEN:-}" ]; then
  echo "send-migrations: set DATA_CONTEXT_TOKEN (the token from the Connect tab)." >&2
  exit 2
fi

glob="${DATA_CONTEXT_GLOB:-migrations/*.sql}"

# Files: the arguments, else the migration files changed against the base ref.
if [ ${#files[@]} -eq 0 ]; then
  if [ -z "$base" ]; then
    if [ "$mode" = "append" ]; then base="HEAD~1"; else base="origin/main"; fi
  fi
  if ! git rev-parse --verify --quiet "$base^{commit}" >/dev/null; then
    echo "send-migrations: cannot find '$base'. In CI, fetch full history (for example fetch-depth: 0) or pass --base." >&2
    exit 2
  fi
  # Added, copied, modified and renamed files; three dots = changes since the common ancestor.
  while IFS= read -r f; do
    [ -n "$f" ] && files+=("$f")
  done < <(git diff --name-only --diff-filter=ACMR "$base"...HEAD -- "$glob")
fi

if [ ${#files[@]} -eq 0 ]; then
  echo "Data Context: no migration files to send (glob '$glob'). Nothing to do."
  exit 0
fi

for f in "${files[@]}"; do
  [ -f "$f" ] || { echo "send-migrations: file not found: $f" >&2; exit 2; }
done

# Branch: CI variables first, then git. A detached HEAD gives an empty branch, which is fine.
branch="${GITHUB_HEAD_REF:-${BITBUCKET_BRANCH:-}}"
if [ -z "$branch" ]; then
  branch="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
  [ "$branch" = "HEAD" ] && branch=""
fi

# Title: explicit, else the last commit subject (a merge commit names the branch, a squash commit the PR title).
title="${DATA_CONTEXT_TITLE:-}"
if [ -z "$title" ]; then
  title="$(git log -1 --pretty=%s 2>/dev/null || true)"
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# Build the JSON with python3 so quoting, newlines and unicode in the SQL are always escaped correctly.
python3 -c '
import json, os, sys
mode, branch, title, issue = sys.argv[1:5]
files = []
for path in sys.argv[5:]:
    with open(path, encoding="utf-8") as fh:
        files.append({"name": os.path.basename(path), "sql": fh.read()})
body = {"mode": mode, "files": files, "branch": branch, "title": title}
if issue:
    body["issueKey"] = issue
sys.stdout.write(json.dumps(body))
' "$mode" "$branch" "$title" "${DATA_CONTEXT_ISSUE_KEY:-}" "${files[@]}" > "$tmp/body.json"

# curl reads the auth header from a private file, so the token never shows up in `ps`.
umask 077
printf 'Authorization: Bearer %s\n' "$DATA_CONTEXT_TOKEN" > "$tmp/header"

set +e
status="$(curl -sS --max-time 60 -o "$tmp/response" -w '%{http_code}' \
  -X POST "$DATA_CONTEXT_URL" \
  -H "@$tmp/header" \
  -H 'Content-Type: application/json' \
  --data-binary "@$tmp/body.json" 2>"$tmp/curl-error")"
curl_exit=$?
set -e

if [ "$curl_exit" -ne 0 ]; then
  echo "Data Context: could not reach the connector ($(tr -d '\r\n' < "$tmp/curl-error"))." >&2
  exit 1
fi

count=${#files[@]}
case "$status" in
  202)
    if [ "$mode" = "append" ]; then
      echo "Data Context: accepted. Appended $count file(s) to the catalog."
    else
      echo "Data Context: accepted. Proposed $count file(s) on the Jira work item."
    fi
    ;;
  400) echo "Data Context: rejected (400). The request was malformed, or no Jira key was found. Put a key such as PLAT-123 in the branch name or title." >&2; exit 1 ;;
  401) echo "Data Context: unauthorized (401). Check DATA_CONTEXT_TOKEN; a Jira admin can create a new one in the Connect tab." >&2; exit 1 ;;
  413) echo "Data Context: too large (413). Send fewer or smaller migration files." >&2; exit 1 ;;
  500) echo "Data Context: the connector hit an error (500). Try again; if it keeps failing, check the app logs." >&2; exit 1 ;;
  *)   echo "Data Context: unexpected response (HTTP $status)." >&2; exit 1 ;;
esac
