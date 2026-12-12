# Build one candidate for both distribution channels

The Pennix fork releases **Linux x64 only**. GitHub Releases provides a
self-contained archive; npm provides `@pennixrv/codegraph` and its exact-version
`@pennixrv/codegraph-linux-x64` optional dependency. Both carry the same compiled
application, Node runtime, native kernel, WASM grammars, schema and viewer.
The embedded SDK runs on its consumer's Node (>=22.5), while the CLI uses the
bundled Node and its Liftoff flags.

## Prepare the local artifacts

Use a clean, committed source checkout with the existing development dependencies.
Select and approve a new version through the maintenance workflow before public
release; building locally does not publish or install anything.

```bash
bash scripts/build-kernel.sh --release-candidate
node scripts/release-notices.mjs kernel "$PWD" "$PWD/codegraph-kernel/prebuilds/linux-x64"
bash scripts/build-bundle.sh linux-x64
bash scripts/pack-npm.sh
```

The release kernel builder checks the clean source commit before and after the
locked Cargo build, uses a fresh temporary Cargo output tree, copies the new
binary and records its identity in `build.json`. Any attempted rebuild invalidates
old release provenance. The notices step requires that matching provenance and
only collects license texts; it cannot assign a source to an unknown binary.
Ordinary `build-kernel.sh` development builds still allow dirty source, without
producing release provenance.

The bundler verifies the official Node download against its release's SHA256SUMS,
runs `npm run clean` followed by `npm run build`, installs locked production
dependencies into temporary staging, and requires the kernel from the same clean
source commit. It does not replace a missing kernel with an unknown cached binary.
If `release/kernel/linux-x64/` is present it takes precedence over the local
prebuild directory; a stale copy there fails instead of silently choosing another.
The clean step removes only the generated root `dist/`, so orphan JS, declarations
and WASM from an earlier build cannot enter a new manifest. Source files and other
build directories are not cleaned.

Outputs:

- `release/codegraph-linux-x64.tar.gz`: the standalone archive.
- `release/npm/`: inspected staging for the main and platform packages.
- `release/npm-tarballs/*.tgz`: the **actual npm packages** to publish.

`pack-npm.sh` consumes the archive, including the SDK declarations and launcher
sources stored inside it. It never fetches declarations from a newer root `dist`
or rebuilds half of a release. Previous npm staging survives a failed check.
The private UI library remains opt-in and is not part of this release cohort.

## Check the files users will consume

```bash
node scripts/release-candidate.mjs channels "$PWD" "$PWD/release"
```

This extracts the archive and both `npm pack` tarballs, compares their source
commit, version, target, file bytes and executable bits, checks the exact platform
dependency and main entry points, and runs the real archive CLI, npm CLI and SDK.
The execution probes use an isolated HOME and do not create a project index.
Missing platform payloads, mismatched builds of the same version, stale types,
missing license files and modified payloads fail the check. A staging directory
alone is insufficient: npm can omit files while packing it.

Every bundle has `release-manifest.json`, including the source commit, lockfile
checksum, Node version/download checksum, kernel identity and a payload inventory.
Both npm packages carry that same manifest. These checks bind local artifacts to
the inspected source; public provenance still comes from the successful release
workflow and its attestations.

## Preserve the license texts

The archive and both npm packages include `LICENSE`, `THIRD_PARTY_NOTICES.txt`
and `licenses/` with the official Node and kernel notices. Production npm
packages retain their own license files. The viewer build emits notices for the
third-party modules actually included by Rollup and for the bundled font assets.
The kernel notices step collects crate license texts and vendored grammar notices.

`scripts/release-licenses/*.json` preserves upstream license texts and their
source URLs for grammars and crates whose source packages omit those files.
Adding or updating a vendored grammar requires checking its notice together with
its source revision. The notices generator rejects a grammar with no notice;
a package's SPDX label alone is not a replacement for its license text.

## Publish without overwriting an existing release

The registered maintenance branch is `main` in `PennixRv/codegraph`. Dispatch
the Release workflow from that branch with the matching package version and
lockfile committed. The workflow freezes the dispatched commit for **both**
kernel and application builds. Its changelog promotion is a separate
documentation commit on the maintenance branch; the promoted notes are passed
as an artifact, not used to change the build source. The release tag and
GitHub/npm provenance therefore describe the same dispatched source commit. It
builds before the full test gate, requires the native kernel tests, verifies the
actual distribution tarballs, and attests those exact files. It publishes the
verified npm tarballs to the official npm registry, platform first, and creates
the GitHub Release after both npm readbacks succeed. Registry readback compares
the actual downloaded tarball bytes and integrity against the local packages,
not only the version strings.

A new dispatch refuses an existing tag or npm version and never overwrites
assets. If attestation or publication fails, rerun the failed jobs in the same
workflow run using its retained artifacts. An existing npm package can be
reused only when its provenance is present and the registry serves the same
verified bytes. Remote publication and Pennix Lifecycle installation remain
separately authorized owner actions.

## Verify a managed rollback

Both exact-version npm packages must exist and be verifiable before a Pennix
Lifecycle rollback. `1.6.3-pennix.6` has a GitHub Release but no npm pair;
`1.6.3-pennix.7` reissued its strict-status fix. Running the `.6` standalone
archive does not replace either npm package or prove a managed rollback.
`1.6.3-pennix.5` is an earlier published npm pair, but reverting to it also
removes the strict-status check for stale framework indexes.

After the Pennix Lifecycle owner executes the exact-version change, verify that
the installed main and platform packages, the Lifecycle lock, and the active
CLI all report the intended version. Check the managed entry point and native
integration from that installation; do not count a cached or standalone
executable as the active package.

A managed installation with a missing platform package refuses CLI **and SDK**
execution and directs the owner to Pennix Lifecycle repair. It does not adopt a
cached bundle. The unmanaged CLI's checksum-verified download and the SDK's
existing cache lookup remain available under their original contracts.

The legacy bundler still contains other platform recipes for compatibility;
they are not Pennix release targets or evidence of platform validation.
