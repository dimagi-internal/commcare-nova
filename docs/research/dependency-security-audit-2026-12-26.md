# Dependency security review, 2026-12-26

This review compares the six advisory matches and two uncertain comparisons in
the December 26 report against the root lock, the published packages and
Nova's consumers. The [proof artifact client](proof-artifact-dependencies-2026-12-26.md)
has its own lock and checked-in bundle.

## Two scoped updates

- **#1063, postcss-selector-parser 7.1.6 to 7.2.1.** shadcn 4.24.1 allows
  `^7.1.6`. [7.1.8 fixed the selector parsing cost](https://github.com/advisories/GHSA-67xj-gfww-g738)
  and the package now carries its own escaping code, removing the sole
  `cssesc` 3.0.0 entry. The [7.2 line](https://github.com/postcss/postcss-selector-parser/blob/7.2.1/CHANGELOG.md)
  adds an optional input limit and adjusts selector flags and declarations.
  The parser entry point still works with shadcn. Nova imports shadcn's
  static Tailwind CSS in [app/globals.css](../../app/globals.css) and has
  no user selector input at this boundary. There is no parser configuration
  for the app to migrate.
- **#1064, Hono 4.13.18 to 4.13.28.** The development profiler brings in
  `@modelcontextprotocol/sdk` 1.32.1, which requests `^4.11.4`. The new
  version also satisfies the `@hono/node-server` 2.1.6 peer. It includes
  the [4.13.26 AWS Lambda adapter fix](https://github.com/advisories/GHSA-fchq-xxfc-3c5m)
  and [4.13.28's stream handling changes](https://github.com/honojs/hono/releases/tag/v4.13.28).
  The SDK's imported Hono exports and declarations remain compatible.
  The local profiler uses WebSockets. The [served MCP endpoint](../../app/api/mcp/dispatch.ts)
  uses `@modelcontextprotocol/server` 2.5.0 on Cloud Run. Neither path
  uses Lambda.

Both changes use the bot's exact registry versions and integrity values.
The published engines accept Node 24.21.0. The strict clean install kept the
profiler's postinstall checks intact. Verification included the production
Next build and browser smoke tests, profiler configuration and seed tests,
and the root and isolated npm audits.

## Other matches

- [SheetJS prototype handling](https://github.com/advisories/GHSA-4r6h-8v6p-xvw6)
  and [parser cost](https://github.com/advisories/GHSA-5pgg-2g8v-p4x9)
  were fixed in 0.19.3 and 0.20.2 respectively. [Document conversion](../../lib/agent/officeConversion.ts)
  already uses the integrity-locked SheetJS CDN tarball for 0.20.3.
- The [semver advisory](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)
  matched 6.3.1 and 7.8.5 in stale ignored standalone output. The root
  lock resolves 6.3.2 and 7.8.6. A fresh build regenerates that output.
- Both Next.js comparisons concerned [the development server advisory](https://github.com/advisories/GHSA-3h52-269p-cp9r).
  The affected lines end before 14.2.30 and 15.2.2. The locked 16.5.1 and
  the older standalone 16.4.6 are outside those ranges. The installed
  development server already checks cross-site requests. Adding origins
  would broaden its allowlist.
- **Open development advisory.** [Zod collection validation](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)
  is fixed in 4.6.6. Nova uses 4.6.7. The exact-pinned
  `agent-react-devtools` 0.4.0 requests `^3.24.0` and resolves 3.25.76
  with a v3 default export. npm reports that version and its parent as two
  high entries for the same advisory. The profiler is private, local and
  opt-in, with no served app input routed to that copy. The audit's proposed
  0.0.0 downgrade would discard the audited profiler. A v4 override would
  violate its API range. Keep tracking this path for a compatible release.

At this revision `npm audit --omit=dev` returned zero findings. That
observation applies to the registry coverage of this lock. The direct
tarball and generated proof client also need their separate checks above.
