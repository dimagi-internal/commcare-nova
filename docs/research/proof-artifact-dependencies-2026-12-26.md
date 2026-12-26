# Proof artifact dependencies, 2026-12-26

The proof jobs load [the bundled artifact client](../../proof/ci/artifacts.mjs)
without installing the application. Its [separate lock](../../proof/ci/vendor/package-lock.json)
keeps `@actions/artifact` 6.2.1 and esbuild 0.28.2. The newest selected
packages shipped December 17. All clear the [root Dependabot configuration](../../.github/dependabot.yml)'s
five-day default and three-day patch cooldowns. The proof image and
hosted jobs use Node 24.21.0 from `.nvmrc`, within
the published engine ranges. The bundle retains its Node 20 syntax target.

## Transport and XML

- `@actions/github` 9.1.1 and both `@actions/http-client` versions (3.0.2 and
  4.0.1) accept Undici 6.29.2 through `^6.23.0`. The change from 6.29.0
  includes the [October 15 TLS, response handling, EventSource and WebSocket fixes](https://github.com/nodejs/undici/releases/tag/v6.29.1).
  The [December 4 patch](https://github.com/nodejs/undici/releases/tag/v6.29.2)
  also covers [backpressure](https://github.com/nodejs/undici/security/advisories/GHSA-h5rf-4xrf-76mc),
  [redirects](https://github.com/nodejs/undici/security/advisories/GHSA-fgj4-8x8v-fqhm),
  [proxy TLS](https://github.com/nodejs/undici/security/advisories/GHSA-5p8q-mfqp-v63m)
  and [proxy credentials](https://github.com/nodejs/undici/security/advisories/GHSA-qfv9-2fjm-5p4m).
  Undici still exposes the `fetch` and `ProxyAgent` APIs the Actions
  adapters import. Nova uses the current run's internal client, with no
  cross-run `findBy`, EventSource, WebSocket or custom TLS options.
- The upload path uses Azure Blob Storage 12.34.0. Its `@azure/core-xml` 1.6.0
  validates XML before parsing and uses `XMLBuilder` for serialization.
  [fast-xml-parser 5.12.1](https://github.com/NaturalIntelligence/fast-xml-parser/releases/tag/v5.12.1)
  (November 13) replaces 5.11.2 within `^5.5.9` and fixes the
  [attribute scanner](https://github.com/advisories/GHSA-7cfw-w2rf-f3jc) and
  [stop-node scanner](https://github.com/advisories/GHSA-474x-hrwr-fgx4).
  It requires [fast-xml-builder 1.3.2](https://github.com/NaturalIntelligence/fast-xml-parser/security/advisories/GHSA-g62r-xqpr-7fwx)
  for the nesting limit, `is-unsafe` 2.0.3 and `strnum` 2.5.1. Azure keeps
  numeric coercion off for tags and attributes. The [December 24 patch](https://github.com/NaturalIntelligence/fast-xml-parser/releases/tag/v5.12.2)
  was still inside cooldown.

## Archive handling

Raw uploads skip archiving. For ZIP uploads the client calls
`archiver.create("zip")`, then supplies explicit files and directory entries.
It never asks the helper to expand patterns. Even [artifact client 6.3.1](https://registry.npmjs.org/@actions%2fartifact/6.3.1)
requires Archiver 7. Its direct and `zip-stream` paths both load
`archiver-utils` 5.0.2, which imports Glob at module load. The override
applies only under `@actions/artifact@6.2.1 → archiver-utils@5.0.2`.
Remove it and the resolver together once that dependency stops loading
the affected Glob line.

- [Glob 14.0.9](https://github.com/isaacs/node-glob/releases/tag/v14.0.9)
  (December 8) replaces deprecated 10.5.0, preserves CommonJS `glob.sync`,
  and fixes [cancellation](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4)
  and [absolute ignore paths](https://github.com/isaacs/node-glob/security/advisories/GHSA-c2rc-mfgr-7g6v).
  Dropping its CLI removes the only `foreground-child → cross-spawn` 7.0.6
  path, including the Windows [batch](https://github.com/advisories/GHSA-ghv9-86vm-4v8m),
  [argument](https://github.com/advisories/GHSA-m6qr-m48x-3xhh) and
  [command](https://github.com/advisories/GHSA-w3gc-668g-rf8f) advisories.
- The [Glob package](https://registry.npmjs.org/glob/14.0.9) exports a
  prebuilt default. Its CommonJS and ESM source maps carry all four
  Minimatch sources from 11.0.10. The 14.0.6 and 14.0.7 releases carried
  11.0.5, which explains [the incomplete bundled fix](https://github.com/isaacs/node-glob/security/advisories/GHSA-hp5p-9wvv-f553).
  [The build](../../proof/ci/vendor/build.mjs) resolves only bare `glob` to
  its public `glob/raw` entry from the importer. This lets esbuild include
  the locked dependencies and leaves subpath imports alone.
- [Minimatch 11.0.15](https://github.com/isaacs/minimatch/releases/tag/v11.0.15)
  replaces 9.0.9, covering [expansion](https://github.com/advisories/GHSA-g3hv-75wg-m249),
  [escaping](https://github.com/advisories/GHSA-c859-jr93-m5j4),
  [cache keys](https://github.com/isaacs/minimatch/security/advisories/GHSA-49wm-jrhm-7jr8)
  and [cache weight](https://github.com/isaacs/minimatch/security/advisories/GHSA-x3pc-7mcg-p4r2).
  It imports [nonrecursive-glob-match 1.1.4](https://github.com/isaacs/nonrecursive-glob-match/security/advisories/GHSA-5r2g-5pfx-4x5m)
  directly. Both shipped December 17. [Brace expansion](https://github.com/juliangruber/brace-expansion/security/advisories/GHSA-6jwq-xf8q-xcwh)
  moves to 5.0.13 with balanced-match 4.0.4, and to 2.1.8 with the existing
  balanced-match 1.0.2 under `readdir-glob → minimatch@5.1.9`.
  [Path-scurry 3.0.2](https://github.com/isaacs/path-scurry/security/advisories/GHSA-86h8-372j-hxmj)
  corrects symlink handling and takes lru-cache 11.5.3.

## Verification and remaining advisories

An isolated `npm ci --ignore-scripts` and `npm ls` confirmed the installed
paths. Registry tarball integrity values matched the changed resolutions.
The vendor lock audit went from nine affected package entries to zero.
Rebuilding with `node proof/ci/vendor/build.mjs --check` reproduced the
committed bundle. Its bytes include the brace expansion step limit and
the matcher work limit absent from Glob's prebuilt entry.

The upstream advisories go beyond that npm audit snapshot. Glob's
[child matching](https://github.com/isaacs/node-glob/security/advisories/GHSA-ph72-6qx5-m2gq)
and [child exclusions](https://github.com/isaacs/node-glob/security/advisories/GHSA-w4g8-mp59-hhc3)
require Glob 15. The latter patch and fixes for
[pattern compilation](https://github.com/isaacs/minimatch/security/advisories/GHSA-p9q2-3w37-w9wr),
[cache eviction](https://github.com/isaacs/minimatch/security/advisories/GHSA-69rp-mmxg-f33g)
and [matcher work limits](https://github.com/isaacs/nonrecursive-glob-match/security/advisories/GHSA-5prq-qm3m-j776)
shipped December 25. The artifact client passes no glob patterns or ignore
rules. A further major override or a cooldown exception has no demonstrated
benefit on this path.
