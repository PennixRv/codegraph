#!/usr/bin/env bash
# Assemble both npm packages from the verified archive, never a second dist build.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCOPE="@pennixrv"
VERSION="${1:-$(node -p "require('$ROOT/package.json').version")}"
SOURCE_COMMIT="$(node "$ROOT/scripts/release-candidate.mjs" source "$ROOT")"
SOURCE_VERSION="$(node -p "require('$ROOT/package.json').version")"
[ "$VERSION" = "$SOURCE_VERSION" ] || { echo "[pack-npm] version differs from frozen source" >&2; exit 1; }
REL="$ROOT/release"
NPM="$REL/npm"
shopt -s nullglob
archives=("$REL"/codegraph-*.tar.gz "$REL"/codegraph-*.zip)
[[ ${#archives[@]} -eq 1 && "${archives[0]}" == "$REL/codegraph-linux-x64.tar.gz" ]] || {
  echo "[pack-npm] require exactly the Linux x64 bundle; rebuild the frozen candidate" >&2; exit 1;
}
WORK="$(mktemp -d "$REL/.npm-XXXXXXXX")"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/npm/main" "$WORK/npm-tarballs"
tar -xzf "${archives[0]}" -C "$WORK"
PLATFORM="$WORK/npm/codegraph-linux-x64"
mv "$WORK/codegraph-linux-x64" "$PLATFORM"
node "$ROOT/scripts/release-candidate.mjs" bundle "$PLATFORM" "$SOURCE_COMMIT" "$VERSION" linux-x64 >/dev/null
node "$ROOT/scripts/check-ui-build.mjs" --root "$PLATFORM/lib"
MAIN="$WORK/npm/main"
cp "$PLATFORM/lib/npm-shim.js" "$PLATFORM/lib/npm-sdk.js" "$PLATFORM/lib/README.md" "$MAIN/"
cp "$PLATFORM/LICENSE" "$PLATFORM/THIRD_PARTY_NOTICES.txt" "$PLATFORM/release-manifest.json" "$MAIN/"
cp -R "$PLATFORM/licenses" "$MAIN/licenses"
PLATFORM="$PLATFORM" MAIN="$MAIN" VERSION="$VERSION" node --input-type=module <<'JS'
import * as fs from 'node:fs';
import * as path from 'node:path';
const { PLATFORM, MAIN, VERSION: version } = process.env;
const manifest = JSON.parse(fs.readFileSync(path.join(PLATFORM, 'release-manifest.json'), 'utf8'));
for (const file of Object.keys(manifest.files)) {
  if (!file.startsWith('lib/dist/') || !file.endsWith('.d.ts')) continue;
  const dest = path.join(MAIN, file.slice(4));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(PLATFORM, file), dest);
}
const repository = { type: 'git', url: 'git+https://github.com/PennixRv/codegraph.git' };
const shared = { version, license: 'MIT', repository };
fs.writeFileSync(path.join(PLATFORM, 'package.json'), JSON.stringify({
  ...shared, name: '@pennixrv/codegraph-linux-x64', os: ['linux'], cpu: ['x64'],
  description: 'CodeGraph self-contained bundle for linux-x64',
  files: ['node', 'lib', 'bin', 'LICENSE', 'THIRD_PARTY_NOTICES.txt', 'licenses', 'release-manifest.json'],
}, null, 2) + '\n');
fs.writeFileSync(path.join(MAIN, 'package.json'), JSON.stringify({
  ...shared, name: '@pennixrv/codegraph', bin: { codegraph: 'npm-shim.js' },
  description: 'Local-first code intelligence for AI agents (MCP). Self-contained — bundles its own runtime.',
  main: 'npm-sdk.js', types: 'dist/index.d.ts',
  exports: { '.': { types: './dist/index.d.ts', default: './npm-sdk.js' }, './package.json': './package.json' },
  optionalDependencies: { '@pennixrv/codegraph-linux-x64': version },
  files: ['npm-shim.js', 'npm-sdk.js', 'dist', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.txt', 'licenses', 'release-manifest.json'],
}, null, 2) + '\n');
JS
node "$ROOT/scripts/release-candidate.mjs" npm "$MAIN" "$PLATFORM" "$SOURCE_COMMIT" "$VERSION" >/dev/null
for dir in "$PLATFORM" "$MAIN"; do
  ( cd "$dir" && npm pack --ignore-scripts --silent --cache "$WORK/cache" --pack-destination "$WORK/npm-tarballs" >/dev/null )
done
cp "${archives[0]}" "$WORK/codegraph-linux-x64.tar.gz"
node "$ROOT/scripts/release-candidate.mjs" channels "$ROOT" "$WORK"
# Keep the previous staging intact until the actual tarballs have passed.
rm -rf "$NPM" "$REL/npm-tarballs"
mv "$WORK/npm" "$NPM"
mv "$WORK/npm-tarballs" "$REL/npm-tarballs"
echo "[pack-npm] verified archive and npm tarballs for $SOURCE_COMMIT"

# ---------------------------------------------------------------------------
# @pennixrv/codegraph-ui — the viewer's components as a Svelte library.
#
# Staged into release/npm-ui/, NOT release/npm/: the workflow publishes
# `release/npm/codegraph-*` by glob, and a directory named codegraph-ui in
# there would be swept into that loop the moment it existed.
#
# OFF by default. The package is prepared, versioned with the engine and
# tested (CG-61), but publishing it is a decision the maintainer has not
# made — and `ui/package.json` still carries `"private": true`, which is what
# actually stops an accidental `npm publish`. Set CODEGRAPH_PACK_UI=1 to build
# the tarball; publishing it additionally means removing that flag.
# ---------------------------------------------------------------------------
if [ "${CODEGRAPH_PACK_UI:-0}" = "1" ]; then
  UIREL="$REL/npm-ui"
  rm -rf "$UIREL"
  mkdir -p "$UIREL"
  ( cd "$ROOT" && npm run build:lib --workspace ui )
  # `npm pack` honours "files" and works on a private package; `npm publish`
  # does not, which is exactly the guard we want to keep for now.
  ( cd "$ROOT/ui" && npm pack --pack-destination "$UIREL" >/dev/null )
  echo "[pack-npm] ${SCOPE}/codegraph-ui@${VERSION} packed (not published) -> $UIREL"
else
  echo "[pack-npm] skipping ${SCOPE}/codegraph-ui (set CODEGRAPH_PACK_UI=1 to pack it)"
fi
