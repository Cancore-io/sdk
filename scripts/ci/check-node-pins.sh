#!/usr/bin/env bash
# Node pin consistency (CAN-3315): .nvmrc is the single source of the Node
# version. Fails on any Dockerfile node image, engines/@types/node major, or
# setup-node literal that disagrees with it, naming file:line.
# A line ending in `# node-pin: ignore` is skipped (e.g. a deliberate negative test).
set -euo pipefail
root="${1:-.}"
cd "$root"
[ -f .nvmrc ] || { echo "check-node-pins: .nvmrc missing in $PWD" >&2; exit 1; }
major="$(sed -E 's/^v//; s/[^0-9].*$//' .nvmrc | head -n1)"
[ -n "$major" ] || { echo "check-node-pins: cannot read a major from .nvmrc" >&2; exit 1; }

mapfile -t files < <(find . \( -name node_modules -o -name .git \) -prune -o -type f \
  \( -name 'Dockerfile*' -o -name '*.Dockerfile' -o -name 'package.json' -o -name 'mise.toml' -o -name '.tool-versions' \
     -o -name '.node-version' -o -name 'docker-compose*.y*ml' -o -name 'compose*.y*ml' -o -path './.github/*' -name '*.y*ml' \) -print | sort)

stale=0
report() { echo "stale Node pin (want $major): $1"; stale=1; }
for f in "${files[@]}"; do
  if [ "${f##*/}" = .node-version ]; then
    n="$(sed -E 's/^v//; s/[^0-9].*$//' "$f" | head -n1)"
    [ "$n" = "$major" ] || report "$f:1:$(head -n1 "$f")"
    continue
  fi
  while IFS= read -r hit; do
    line="${hit#*:}"
    case "$line" in *'# node-pin: ignore'*) continue ;; esac
    # whole-line comments (YAML, Dockerfile) describe pins, they do not set one
    printf '%s\n' "$line" | grep -qE '^[[:space:]]*#' && continue
    found="$(printf '%s\n' "$line" | grep -oE '(^|[[:space:]"'"'"'=/])node:[0-9]+|("node": *"[^0-9"]*|"@types/node": *"[^0-9"]*|^[[:space:]]*node *= *"?|^nodejs +|NODE_VERSION=)[0-9]+' | grep -oE '[0-9]+$' || true)"
    # floating tags only where an image is named (image: also covers docker-image://); `node:fs` imports are not images
    if printf '%s\n' "$line" | grep -qE '^[[:space:]]*FROM[[:space:]]|image:|docker (run|pull)|NODE_IMAGE=' &&
       printf '%s\n' "$line" | grep -qE '(^|[[:space:]"'"'"'=/])node:[a-z]|^[[:space:]]*FROM[[:space:]]+node([[:space:]]|$)|image:[[:space:]]*node[[:space:]]*$'; then
      report "$f:$hit (floating node tag, pin the major)"
    fi
    for n in $found; do [ "$n" = "$major" ] || report "$f:$hit"; done
    if printf '%s\n' "$line" | grep -qE '^[[:space:]]*node-version:'; then
      report "$f:$hit (setup-node must use node-version-file: .nvmrc)"
    fi
  done < <(grep -nE 'node:[0-9a-z]|^[[:space:]]*FROM[[:space:]]+node([[:space:]]|$)|image:[[:space:]]*node[[:space:]]*$|"node": *"|"@types/node"|^[[:space:]]*node-version:|^[[:space:]]*node *=|^nodejs |NODE_VERSION=[0-9]' -- "$f" || true)
done
# Self-hosted runners lack libatomic.so.1, which the Node 26 binary needs: a job there
# gets Node through ./.github/actions/setup-node26, never actions/setup-node directly.
# GitHub-hosted (ubuntu-/macos-/windows-) and `container:` jobs are exempt.
while IFS= read -r hit; do report "$hit (self-hosted job: use ./.github/actions/setup-node26)"; done < <(
  for f in "${files[@]}"; do
    case "$f" in ./.github/workflows/*) ;; *) continue ;; esac
    awk -v f="$f" '
      function flush() { if (job != "" && !hosted && !boxed) for (i = 1; i <= n; i++) print hits[i]; n = 0 }
      function indent(l) { match(l, /^ */); return RLENGTH }
      /^jobs:/ { injobs = 1; jind = -1; next }
      injobs && /^[^ #]/ { flush(); injobs = 0 }
      !injobs || /^[[:space:]]*(#|$)/ { next }
      jind < 0 { jind = indent($0) }
      indent($0) == jind && /^ *("[^"]+"|[A-Za-z0-9_-]+):[[:space:]]*(#.*)?$/ { flush(); job = $1; hosted = 0; boxed = 0; pind = -1; next }
      job != "" && pind < 0 { pind = indent($0) }
      # An expression runner may resolve to a self-hosted label even when its fallback names a hosted image (BUG-1949).
      indent($0) == pind && /^ *runs-on:/ { if ($0 ~ /(ubuntu|macos|windows)-/ && $0 !~ /cancore|self-hosted|[$][{][{]/) hosted = 1 }
      indent($0) == pind && /^ *container:/ { boxed = 1 }
      /uses:[[:space:]]*actions\/setup-node@/ && !/# node-pin: ignore/ { hits[++n] = f ":" NR ":" $0 }
      END { flush() }' "$f"
  done)
[ "$stale" = 0 ] && echo "check-node-pins: every pin resolves to Node $major (${#files[@]} files)"
exit "$stale"
