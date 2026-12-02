# Contributing

Thanks for contributing to `@konstit/csv`. This guide covers repository setup,
examples, validation, native development, prebuild maintenance, and releases.

Corpus downloads and benchmark methodology, commands, and results are documented
in [`docs/benchmarks.md`](docs/benchmarks.md).

## Development prerequisites

Use Bun 1.4.5 or later in the 1.x series for development. CI uses 1.4.4, which
supports the type checker used by `bun run lint`. The published package targets
Bun `^1.4.5`. A fresh clone includes the tracked native prebuilds, so the
TypeScript API, examples, and tests can run without compiling native code first.

Native development additionally requires:

- CMake 3.25 or newer
- Ninja
- Git
- Clang or AppleClang
- `clang-format` for the native formatting check

CMake downloads the pinned Highway and `unordered_dense` sources on the first
configure. Native test configurations also download pinned Catch2 sources.
Fetched sources are reused from `.cache/fetchcontent/`.

## Set up a clone

```sh
bun install --frozen-lockfile
bun run csv --help
bun run examples/api-rows-transforms.ts
```

These commands use the CLI in your checkout and the included [sample orders](examples/orders.csv).

## Run examples

Every example reads the bundled [orders.csv](examples/orders.csv). Run these commands from the repository root.

| Task                                                          | Source                                                    | Command                                   |
| ------------------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------- |
| Stream the first data row                                     | [print-first-rows.ts](examples/print-first-rows.ts)       | `bun run example:first-rows`              |
| Parse bytes already in memory                                 | [api-parse.ts](examples/api-parse.ts)                     | `bun run examples/api-parse.ts`           |
| Filter by column name and return selected fields as objects   | [api-rows.ts](examples/api-rows.ts)                       | `bun run example:api:rows`                |
| Count all orders and orders matching a filter                 | [api-count.ts](examples/api-count.ts)                     | `bun run example:api:count`               |
| Clean text and format amounts and order IDs                   | [api-rows-transforms.ts](examples/api-rows-transforms.ts) | `bun run examples/api-rows-transforms.ts` |
| Read a byte stream, skip empty lines, and bound record size   | [api-stream.ts](examples/api-stream.ts)                   | `bun run examples/api-stream.ts`          |
| Detect gzip and the CSV delimiter                             | [api-compressed.ts](examples/api-compressed.ts)           | `bun run examples/api-compressed.ts`      |
| Validate the header and data rows                             | [api-strict-options.ts](examples/api-strict-options.ts)   | `bun run example:api:strict-options`      |
| Store typed options with a known schema                       | [api-typed-options.ts](examples/api-typed-options.ts)     | `bun run example:api:typed-options`       |
| Read selected fields from disposable native batches           | [api-batches.ts](examples/api-batches.ts)                 | `bun run example:api:batches`             |
| Parse independent file ranges that start on record boundaries | [api-shards.ts](examples/api-shards.ts)                   | `bun run example:api:shards`              |

## Validate changes

Run the tests and static checks while developing:

```sh
bun test --dots --coverage
bun run lint
```

CI requires 100% line and function coverage for the Bun runtime code. The
native C++ tests run separately.

Install the repository's pre-push hook once per clone:

```sh
bun run hooks:install
```

The hook builds the host's native libraries, checks TypeScript and C++
formatting, and runs the linters, type checker, and C++ tests. It enforces 100%
Bun line and function coverage against the fresh host library. On Linux x64
the hook builds the host library. On macOS it builds both Darwin targets and
uses Docker for the Linux x64 build. The hook copies the libraries into
`prebuilds/` after validation passes. Run
`bun run prepush` for validation only or run the full hook manually with:

```sh
bun scripts/pre-push.ts
```

Files copied by the hook are working-tree builds. Release artifacts come from
the [tracked prebuild workflow](#maintain-tracked-prebuilds).

## Develop the native library

To rebuild the native libraries for the current host while working on C++:

```sh
bun run build:native
bun run stage:native
```

The build writes architecture-specific outputs under
`build/<platform>-<arch>/`. On macOS, `bun run build:native` builds both
`darwin-arm64` and `darwin-x64`. In a source checkout, the FFI loader uses the
tracked library under `prebuilds/<platform>-<arch>/` by default. Set
`CSV_NATIVE_LIBRARY_PATH` to an absolute library path when testing a specific
local build. Target-specific and legacy build paths are fallbacks when no
tracked prebuild exists. The compiled package always loads its bundled prebuild.

The native library must provide all symbols required by the TypeScript bindings.
Imports fail immediately when a symbol is missing. Rebuild the library from the
matching source revision when using `CSV_NATIVE_LIBRARY_PATH`.

The native library uses C++23 and builds with Clang for macOS ARM64/x64 and
Linux x64. Use a C++ standard library that provides `std::string::resize_and_overwrite`.
ARM64 requires NEON, and x64 requires AVX2.

On macOS, build and stage the Linux x64 prebuild with Docker Desktop:

```sh
bun run prebuilds:linux
```

This command caches a builder image based on `ubuntu:latest` with Clang, CMake, and Ninja,
mounts the repository at `/work`, builds the existing `linux-x64-release`
preset, and stages `prebuilds/linux-x64/libcsv_native.so`.

To rebuild and stage all three targets locally, run this on macOS with Docker running:

```sh
bun run prebuilds:all
```

For direct target-specific builds, use the CMake presets. Use `ctest` to run the
native test suite after building with the sanitize preset:

```sh
cmake --preset darwin-arm64-release
cmake --build --preset darwin-arm64-release
cmake --preset linux-x64-sanitize
cmake --build --preset linux-x64-sanitize
ctest --preset linux-x64-sanitize
```

If no matching library exists, imports fail with:

```txt
native library not found. Run: bun run build:native
```

## Maintain tracked prebuilds

Tracked prebuilds are the native inputs used to assemble releases. Use the
manual **Update prebuilds** workflow to rebuild and test every supported target.
The workflow records the runner and toolchain, signs each binary with a GitHub
build attestation, and creates one `tracked-prebuilds-<commit>` artifact.
Download that artifact, replace `prebuilds/`, and commit the result. Any prebuilds
without the required attestations must go through this workflow before release.

For a manual multi-host update without attestations, build and stage all
targets, then record and verify the binaries and native source inputs:

```sh
bun scripts/verify-native-package.ts --update-manifest
bun run verify:native-package
```

This local route produces checksum metadata only. Release publication requires
the attested workflow output.

Normal CI verifies and tests the tracked Linux prebuild without compiling native
code. A separate **Native source** workflow builds and tests Linux x64 only when
native source or build files change. Package release jobs do not rebuild native
code. Release publication verifies that each committed binary was signed by the
**Update prebuilds** workflow and that its attested source inputs match the
release commit.

## Build and release the package

Package assembly is separate from publication. `bun run build:package` verifies
the committed native libraries, uses Bun's transpiler for runtime JavaScript,
and uses TypeScript for declarations. It does not rebuild native code. The
JavaScript and declarations are written to `dist/`.

Build and smoke-test a tarball locally with these commands.

```sh
bun run pack:package /tmp/konstit-csv.tgz
bun scripts/test-package.ts /tmp/konstit-csv.tgz "$(git rev-parse HEAD)"
```

The tarball README links to guides at the source commit. For releases, those
links use the release tag. The **Package** workflow packs the tracked prebuilds
once, attests the tarball, and smoke-tests that exact file on Linux x64 and
macOS ARM64/x64. Run the workflow with a release tag to create a draft release, attach the tested
tarball, publish the immutable release, and publish the same tarball through the
protected `npm-publish` environment. Leave the release tag empty to build and
test without publishing.

Commit project changes before starting a release, then run the release command
from a clean `main` branch:

```sh
bun run release 0.4.2
```

The release script updates `package.json`, validates the project, creates the
release commit and annotated tag, pushes both atomically, starts the **Package**
workflow, waits for it, and verifies the immutable GitHub release and npm
version.

Use native mode only after the native source commit is already on
`origin/main`:

```sh
bun run release 0.4.2 --update-prebuilds
```

Native mode runs the manual **Update prebuilds** workflow for all supported
targets, downloads and verifies its tracked artifact, and commits the complete
`prebuilds/` replacement before continuing with the normal release flow.
