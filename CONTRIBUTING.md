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

The API examples run against the checked-in `examples/orders.csv` by default.

```sh
bun run example:first-rows
bun run example:api:rows
bun run example:api:count
bun run example:api:batches
bun run example:api:typed-options
bun run example:api:strict-options
bun run example:api:shards
```

### Example environment variables

The bundled sample uses commas. When you supply a different input file, the
default delimiter is a semicolon. Example-specific variables take precedence
over their benchmark counterparts.

| Variable                    | Default or fallback                                                             | Purpose                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `CSV_EXAMPLE_FILE`          | `CSV_BENCH_FILE`, then `examples/orders.csv`                                    | Input file for examples                                                                           |
| `CSV_BENCH_FILE`            | unset                                                                           | Benchmark input; also supplies the example input when `CSV_EXAMPLE_FILE` is unset                 |
| `CSV_EXAMPLE_DELIMITER`     | `CSV_BENCH_DELIMITER`, then `,` for the bundled sample or `;` for a custom file | Field delimiter for examples                                                                      |
| `CSV_BENCH_DELIMITER`       | unset                                                                           | Benchmark delimiter; also supplies the example delimiter when `CSV_EXAMPLE_DELIMITER` is unset    |
| `CSV_EXAMPLE_CHUNK_SIZE`    | `CSV_BENCH_CHUNK_SIZE`, then `8 MiB`                                            | Bytes read per example chunk                                                                      |
| `CSV_BENCH_CHUNK_SIZE`      | unset                                                                           | Benchmark chunk size; also supplies the example chunk size when `CSV_EXAMPLE_CHUNK_SIZE` is unset |
| `CSV_EXAMPLE_COLUMNS`       | `0,1,2`                                                                         | Comma-separated, zero-based columns selected by examples                                          |
| `CSV_EXAMPLE_LIMIT`         | `CSV_PRINT_ROWS`, then `10`                                                     | Maximum number of rows printed; some examples may parse more rows                                 |
| `CSV_PRINT_ROWS`            | unset                                                                           | Fallback print limit when `CSV_EXAMPLE_LIMIT` is unset                                            |
| `CSV_EXAMPLE_FILTER_COLUMN` | First selected column, usually `0`                                              | Zero-based source column used by filter examples                                                  |
| `CSV_EXAMPLE_FILTER_VALUE`  | unset                                                                           | Optional value for filter examples; unset disables the optional filter                            |

To run an example with the large corpus, first follow the [dataset setup](docs/benchmarks.md#prepare-the-datasets).

```sh
CSV_EXAMPLE_FILE=corpus/large/example.csv bun run example:api:rows
```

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

This command caches an Ubuntu 24.04 builder image with Clang, CMake, and Ninja,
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
