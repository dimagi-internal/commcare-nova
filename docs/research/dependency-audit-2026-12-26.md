# Nova dependency review, 2026-12-26

The six proposals share the December 26 audit window. The
[security review](dependency-security-audit-2026-12-26.md) covers the two advisory PRs in
[#1066](https://github.com/dimagi-internal/commcare-nova/pull/1066). The remaining updates fit one
install and one set of compatibility checks.

| Proposal | Reviewed commit | Disposition |
| --- | --- | --- |
| [#1059](https://github.com/dimagi-internal/commcare-nova/pull/1059) | [`a693a9eb0`](https://github.com/dimagi-internal/commcare-nova/commit/a693a9eb0008a09e08423e396dc58bbb0a8d2851) | Replace the Android workflow's Gradle installer. Keep Gradle 8.14.4. |
| [#1060](https://github.com/dimagi-internal/commcare-nova/pull/1060) | [`87dfa0f00`](https://github.com/dimagi-internal/commcare-nova/commit/87dfa0f00c5465ab25a668b7d1302578d81d3461) | Adopt the weekly npm group, including the MDX peer and the patched Next runtime. |
| [#1061](https://github.com/dimagi-internal/commcare-nova/pull/1061) | [`36e56d977`](https://github.com/dimagi-internal/commcare-nova/commit/36e56d9773d7baf1b3c36d1980b1f430166e1040) | Install Fumadocs Core 17.0.3 with UI 17.0.3. |
| [#1062](https://github.com/dimagi-internal/commcare-nova/pull/1062) | [`b72004d02`](https://github.com/dimagi-internal/commcare-nova/commit/b72004d0239e5865b50c592f3d79410e83c9c23c) | Install Fumadocs UI 17.0.3 with its exact Core peer. |
| [#1063](https://github.com/dimagi-internal/commcare-nova/pull/1063) | [`c3b59786f`](https://github.com/dimagi-internal/commcare-nova/commit/c3b59786f33462932496ee3eb129eeb1c1e0a47e) | Use the proposed postcss-selector-parser 7.2.1 resolution in #1066. |
| [#1064](https://github.com/dimagi-internal/commcare-nova/pull/1064) | [`fc790cdf8`](https://github.com/dimagi-internal/commcare-nova/commit/fc790cdf805a05075712ce1c9cfe061f4f67d0d6) | Use the proposed Hono 4.13.28 resolution in #1066. |

The npm comparison starts at `38bed6b0f`. Changes to the security branch are preserved. The review
checked the published packages against their lockfile integrity values, compared manifests, declarations
and executed code, then traced the changes through Nova's imports and generated builds. Verification
used Node 24.21.0 and npm 12.0.2. The [update policy](../../.github/dependabot.yml) allows five days for
routine releases and three for patches. The Node type major, Workflow 2 exclusion, audited profiler
pins, existing React peer overrides and strict install-script policy stay in place.

## How the resolutions fit together

- [Fumadocs Core and UI 16.20.1 to 17.0.3](https://github.com/fuma-nama/fumadocs/releases/tag/fumadocs@17.0.3)
  need the same release. The older MDX peer excludes Core 17.
  [MDX 16.0.1 to 16.1.4](https://github.com/fuma-nama/fumadocs/releases/tag/fumadocs-mdx@16.1.4) accepts
  both Core majors. This explains the two standalone install failures. The paired update promotes the
  existing Base UI dependencies into the production graph and drops the unused Radix, Ramka and Shiki
  branches. Nova still uses its own Radix packages. After #1066 merged, Dependabot closed #1060 and
  refreshed both proposals from [17.0.1](https://github.com/fuma-nama/fumadocs/releases/tag/fumadocs@17.0.1)
  to the December 20 release. The installed pair matches both refreshed tarball integrity values.
- [strtok3 10.8.0 to 10.10.0](https://github.com/Borewit/strtok3/releases/tag/v10.10.0) was already
  resolved by the weekly group. Its new public tokenizer is a direct import, so the manifest now
  requires that release. The matching React type override follows the bot. The old Testcontainers
  override no longer has a parent.
- Comparing the final lock with npm's resolved combination leaves seven changed package entries. Two are
  nested Undici copies, and five belong to Glob. All are compatible resolutions within the existing
  majors. The two advisory updates in #1066 remain intact.

## Android proof

[Gradle Actions 6](https://github.com/gradle/actions/releases/tag/v6.0.0) defaults to a separately
licensed caching component. Gradle also offers
[open-source Basic Caching since 6.1](https://blog.gradle.org/choice-clarity-future-caching-gradle-actions).
The [action inputs](https://github.com/gradle/actions/blob/v6.1.0/setup-gradle/action.yml)
take a version but have no input for Nova's pinned distribution checksum.
The workflow now reads the version, HTTPS URL and expected SHA-256 from the
[existing proof pin](../../proof/android/toolchain.json), checks the distribution before extraction and
uses the existing
[setup-java cache](https://github.com/actions/setup-java/blob/v6/README.md#caching-packages-dependencies).
This removes the v5 action without accepting new terms or adding a second version source.

Gradle 8.14.4 reported three uses of
[deprecated generated setters](https://docs.gradle.org/8.14.4/userguide/upgrading_version_8.html#groovy_space_assignment_syntax).
Both Android namespaces and the companion's `buildConfig` flag now use explicit assignment.
The local check executed the install step, then the companion's debug unit tests and both debug
assemblies with JDK 17 and Android SDK 36. The separate hosted emulator workflow remains manual.

## Runtime and observability

- [Next 16.5.1 to 16.5.2](https://github.com/vercel/next.js/releases/tag/v16.5.2) backports fixes
  relevant to streaming route handlers, Server Actions, image optimization, proxy matching and build
  output. [16.5.3](https://github.com/vercel/next.js/releases/tag/v16.5.3) includes those fixes. Nova
  keeps the default build directory, explicit host routing and existing instrumentation. The browser
  uses Next's vendored React. The separately installed React 19.3.1 continues to supply component tests
  and peers.
- Sentry moves from 11.24.0 through
  [11.25](https://github.com/getsentry/sentry-javascript/releases/tag/11.25.0),
  [11.26](https://github.com/getsentry/sentry-javascript/releases/tag/11.26.0) and
  [11.27](https://github.com/getsentry/sentry-javascript/releases/tag/11.27.0). The new
  [exhaustive collection policy](https://github.com/getsentry/sentry-javascript/blob/11.27.0/packages/core/src/types/datacollection.ts)
  makes additional server and edge data categories a compile-time decision. Nova disables MCP inputs and
  outputs and stack variables, retains five source context lines and preserves its separate browser
  policy. Keep the POST tunnel and the SDK's
  [Turbopack instrumentation](https://github.com/getsentry/sentry-javascript/blob/11.27.0/packages/nextjs/src/config/turbopack/generateValueInjectionRules.ts).
  A second registration would duplicate work.
- The standalone probe boots the generated instrumentation with a local transport. It checks release and
  frame identity, preserves diagnostic fields, and refuses synthetic cookies and identifying header and
  query values in captured events. The full Linux image check belongs to PR CI.

## Generation, metering and chat

- [ai 7.1.4 to 7.1.14](https://github.com/vercel/ai/releases/tag/ai@7.1.14),
  [@ai-sdk/openai 4.0.133 to 4.0.140](https://github.com/vercel/ai/releases/tag/@ai-sdk%2Fopenai@4.0.140)
  and [@ai-sdk/react 4.0.200 to 4.0.210](https://github.com/vercel/ai/releases/tag/@ai-sdk%2Freact@4.0.210)
  agree on the same AI SDK. Nova still uses the Workflow 1.0.70 client transport with the root `ai`
  override. Its schema reader and Nova's SSE producer need to agree. The
  [React hydration change](https://github.com/vercel/ai/releases/tag/@ai-sdk%2Freact@4.0.202) applies to
  an MCP app renderer outside this path.
- Since [AI SDK 7.1.5](https://github.com/vercel/ai/releases/tag/ai@7.1.5), a provider failure before
  output can replace an accepted stream using the request's retry budget. Ordinary edits allow four
  retries, structured standalone generation uses the SDK default of two and the durable architect, peer
  and translator use none. Their ledger owns each attempt. Keep `streamRetries` unset. Recoverable
  failure before output and a restart after partial work have different settlement rules.
- [Attempt metering](../../lib/agent/modelAttemptUsage.ts) observes failed Responses events only inside
  the OpenAI adapter. It keeps validated counters and removes raw events before the SDK consumes them. A
  replacement attempt waits for the preceding usage write. A final failure can supply a receipt even
  when the SDK rejected every result promise. The final step consumes it once. Abort joins an
  outstanding write. Standalone extraction still needs its final receipt to publish. Superseded attempts
  accrue their reported cost without incrementing the completed step count.
- [Stream errors](https://ai-sdk.dev/docs/reference/ai-sdk-errors/ai-stream-provider-error) and
  [exhausted retries](https://ai-sdk.dev/docs/reference/ai-sdk-errors/ai-retry-error) use the final
  cause for classification, including retryability, quota decisions, timeout and allowed request
  identifiers. Loopback Responses peers exercise the real adapters, retry exhaustion, cancellation and
  the absence of provider payloads in application events. No schema, prompt, model or external plugin
  instructions changed.
- During a cold reconnect the SDK can create an empty assistant response before writing its first delta.
  [NovaChat](../../lib/chat/novaChat.ts) and [its transport](../../lib/chat/novaChatTransport.ts)
  preserve the matching saved prefix as that response grows. A second reconnect can replay a partially
  displayed step. Only saved steps count toward the cursor. A completed answer and staged files survive
  a delayed refresh. The browser tests exercise question continuation, conversation switching,
  cancellation and attachment turns.
- The [model-aware options](https://github.com/vercel/ai/releases/tag/ai@7.1.8) and
  [cache breakpoint filter](https://github.com/vercel/ai/releases/tag/@ai-sdk%2Fopenai@4.0.136) retain
  the current strictness, compaction, encrypted reasoning and cache requests. Provider 4.0.43 and
  provider-utils 5.0.96 supply those types.
  [Durable tool metadata](https://github.com/vercel/ai/releases/tag/@ai-sdk%2Fprovider-utils@5.0.94) is
  for SDK-managed execution. Nova records tool outcomes itself. The updated MCP client,
  [Gateway](https://github.com/vercel/ai/releases/tag/@ai-sdk%2Fgateway@4.0.172) and
  [Vercel OIDC](https://github.com/vercel/vercel/blob/main/packages/oidc/CHANGELOG.md) are transitive.
  Nova connects directly to OpenAI, serves its own MCP endpoint and needs no gateway CLI or token
  refresh flow.

## Database, credentials and storage

- [Kysely 0.29.9 to 0.29.10](https://github.com/kysely-org/kysely/releases/tag/v0.29.10) waits for
  in-flight queries when leaving transaction and connection callbacks. Nova finishes work inside each
  callback and releases session locks in `finally`. The case-store test owner rolls back its controlled
  transaction. The isolated database handles now reflect their migrated schema. The owner-hop harness
  uses [`$extendTables`](https://github.com/kysely-org/kysely/blob/v0.29.10/src/kysely.ts), and the HQ
  key history read replaces the
  [deprecated ordering overload](https://github.com/kysely-org/kysely/blob/v0.29.10/src/query-builder/select-query-builder.ts)
  with chained calls in the same four-column order. These changes preserve retained case identity.
- [Cloud SQL connector 1.13.1 to 1.13.2](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/releases/tag/v1.13.2)
  improves failed refresh cleanup and
  [shutdown after failed initialization](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/pull/676).
  Service and migration pools keep IAM and private IP. Operators keep their explicit public path. LISTEN
  reconnects reuse the connector. The regenerated
  [SQL Data client 0.35.1](https://github.com/googleapis/google-cloud-node/blob/sql-v0.35.1/packages/google-cloud-sql/CHANGELOG.md)
  is outside Nova's instance-name path. Local Postgres exercises the storage contract without a cloud
  connection.
- [KMS 6.5.0 to 6.5.1](https://github.com/googleapis/google-cloud-node/releases/tag/kms-v6.5.1) updates
  its GAX floor. Keep explicit initialization so a credential failure stays on the awaited request.
  [Storage 9.0.0 to 9.1.0](https://github.com/googleapis/google-cloud-node/releases/tag/storage-v9.1.0)
  adds [credential domain checks](https://github.com/googleapis/google-cloud-node/blob/storage-v9.1.0/handwritten/storage/src/util.ts).
  A synthetic credential for a different domain fails before the local bucket peer receives a request.
  The other HTTP cases use pass-through credentials to exercise create-only uploads, missing and refused
  reads, resumable transfers and bounded retries.
- The connector, Storage,
  [GAX 6.18.1](https://github.com/googleapis/google-cloud-node/blob/google-gax-v6.18.1/core/packages/gax/CHANGELOG.md)
  and CI's credential check share
  [Google Auth 11.4.1](https://github.com/googleapis/google-cloud-node/releases/tag/google-auth-library-v11.4.1).
  The probe checks the token path. It does not prove a Cloud SQL connection.
  [Gaxios 8.4.0](https://github.com/googleapis/google-cloud-node/releases/tag/gaxios-v8.4.0),
  [proto3 JSON serializer 4.2.0](https://github.com/googleapis/google-cloud-node/releases/tag/proto3-json-serializer-v4.2.0),
  [retry-request 9.2.0](https://github.com/googleapis/google-cloud-node/releases/tag/retry-request-v9.2.0)
  and [Google logging utilities 2.4.0](https://github.com/googleapis/google-cloud-node/releases/tag/google-logging-utils-v2.4.0)
  need no new telemetry settings or direct imports.
- [@noble/hashes 2.5.0 to 2.5.1](https://github.com/paulmillr/noble-hashes/releases/tag/2.5.1) leaves
  the published SHA-2 and utility modules used for opening-day assignments and upload digests
  byte-identical. Stored assignments and incremental upload verification keep their existing format.

## Documentation, labels and media

- The [Fumadocs 17 migration](https://www.fumadocs.dev/docs/next/upgrade/v17) moves syntax highlighting
  to Highlights. [Nova's theme](../../source.config.ts) maps its token scopes to the existing light and
  dark variables. This eliminates the Shiki theme adapter and its optional engine. The MDX server loader
  still reads the body, table of contents, processed text and structured search records. The new client
  collection API would duplicate the existing server path.
- [Core 17.0.2](https://github.com/fuma-nama/fumadocs/releases/tag/fumadocs@17.0.2) normalizes encoded
  page URLs and changes locale matching. Nova resolves the page and Markdown routes by slug and
  supplies its own translations without the locale middleware.
  [Core 17.0.3](https://github.com/fuma-nama/fumadocs/releases/tag/fumadocs@17.0.3) separates the React
  Server Components entry point used by the MDX renderer from the component probe for other runtimes.
  The UI package's JavaScript is unchanged from 17.0.1. Its declarations and exact Core peer changed.
- The Base UI search popup mounts outside the docs layout. Style the popup and close control directly.
  Preserve the table grid, accessible names and 44-pixel targets. The
  [docs-host browser test](../../e2e/tests/app/public.spec.ts) uses the built index, checks selected
  results after each arrow, follows a result, returns after refresh and measures a real table row
  against its header.
- [markdown-to-jsx 9.11.0 to 9.12.0](https://github.com/quantizor/markdown-to-jsx/blob/01c331c51c219aacdad58da8b37ff66d0d739b39/lib/CHANGELOG.md#9120)
  provides native line breaks. Chat and Web Apps use them even around expression references. Android
  joins soft breaks with a space and preserves hard breaks and paragraphs. Determine the break before
  removing markup. Keep raw HTML inert, external image requests disabled and the existing link policies.
  The renderer already supplies [table keys](https://github.com/quantizor/markdown-to-jsx/pull/859), so
  the local table wrappers can go.
- [music-metadata 13.2.1 to 13.6.0](https://github.com/Borewit/music-metadata/releases/tag/v13.6.0)
  supports cancellation and
  [distinguishes MP3 carried in an MP4 audio track](https://github.com/Borewit/music-metadata/pull/3088).
  The [range reader](../../lib/media/randomAccess.ts) now uses
  [strtok3's public random-access base](https://github.com/Borewit/strtok3/releases/tag/v10.9.0) for
  cursor movement, seeks and peeks. Nova bounds each read and retains the deadline, allocation limits
  and first storage failure even if the parser accepts partial metadata. A delayed request can finish
  after cancellation. No later range may start.
- The new [AMR parser](https://github.com/Borewit/music-metadata/releases/tag/v13.3.0) accepts more
  formats than Nova's playback contract. Keep the single-channel header and payload checks. Keep the
  AAC, video profile and PCM rules too. Tests compare bytes with ranged reads, change the actual decoder
  descriptor and hold a trailer read past the deadline.

## Builder and Preview

| Package | Consumer decision |
| --- | --- |
| [Atlaskit auto-scroll 3.2.1 to 3.2.2](https://github.com/atlassian/pragmatic-drag-and-drop/blob/main/packages/auto-scroll/CHANGELOG.md#322) | The registry now uses a weak map. The form list still releases registrations and limits vertical scrolling to field drags. |
| [React Virtual 3.14.34 to 3.15.1](https://github.com/TanStack/virtual/releases/tag/@tanstack%2Freact-virtual@3.15.1) and [Virtual Core 3.20.0 to 3.21.1](https://github.com/TanStack/virtual/releases/tag/@tanstack%2Fvirtual-core@3.21.1) | Use the new [key type](https://github.com/TanStack/virtual/releases/tag/@tanstack%2Freact-virtual@3.15.0) to keep the virtualizer, stored measurements and scroll restoration on the same string identities. Keep estimates for unmeasured rows because section navigation needs them. |
| [Lezer LR 1.4.13 to 1.4.14](https://code.haverbeke.berlin/lezer/lr/src/commit/94fbb21462d0b283f9b81cd6d908e3d7dc1087a1/CHANGELOG.md) | The skipped-node context and dialect changes leave the XPath parser's external tokenizers and CodeMirror configuration intact. No named dialect or generated grammar change is needed. |
| [Radix controllable state 1.3.3 to 1.3.4](https://github.com/radix-ui/primitives/pull/4392) | The hook's runtime dependencies on warning and development utilities are unchanged. Its adjacent [ARIA utility update](https://github.com/radix-ui/primitives/pull/4387) does not own the new docs dialog. Keep the existing reasoning disclosure state. |
| [Immer 11.2.14 to 11.2.15](https://github.com/immerjs/immer/releases/tag/v11.2.15) | Deferred copies and iterative freezing preserve the outer draft contract. Keep explicit settlement of nested edits, structural sharing and draft snapshot tests. |
| [Motion 15.0.2 to 15.0.3](https://github.com/motiondivision/motion/blob/v15.0.3/CHANGELOG.md#1503-2026-12-11) | Use the matching Framer Motion and Motion DOM releases with the current React imports. Keep layout cancellation, reduced motion and explicit exit ownership. |
| [DayPicker 10.0.2 to 10.0.3](https://github.com/gpbl/react-day-picker/releases/tag/v10.0.3) | The standard grid, stable buttons and worker locale remain appropriate. The updated timezone dependency floor is already met. |
| [tw-animate-css 1.4.0 to 1.5.0](https://github.com/Wombosvideo/tw-animate-css/releases/tag/v1.5.0) | The global stylesheet still resolves the CSS export. Updated slide and height rules need no new utilities in Nova's templates. |
| [Iconify Tabler 2.0.13 to 2.0.15](https://github.com/tabler/tabler-icons/releases/tag/v3.59.0) | The upstream set reaches 3.59.0. The 220 distinct imported icon modules retain identical bytes. Keep offline static imports. |
| [React declarations 19.3.3 to 19.3.4](https://github.com/DefinitelyTyped/DefinitelyTyped/commit/08e6867b99808cb8730702aa549eac3796a0544e) | The AutoFill template was reformatted. Keep the exact dependency and override synchronized with each other. |

## Development and build tools

- [Biome 2.6.10 to 2.6.11](https://github.com/biomejs/biome/releases/tag/%40biomejs%2Fbiome%402.6.11)
  changes where short union aliases fit. A separate formatting commit contains all 207 joins in 188
  files. Parsed TypeScript and JSX, including comment text, matched after excluding locations and
  formatting metadata. Existing lint settings remain in force.
- [Playwright 1.65.2 to 1.66.0](https://github.com/microsoft/playwright/releases/tag/v1.66.0) moves to
  Chromium 160. The XPath harness uses the page predicate, the accessibility checks inspect roles and
  names, and Nova's session fixtures set the cookie path explicitly. The editor proof supplies the root
  origin. No fixed snapshot, cookie default or retry setting needed relaxation.
- On macOS 27.3.1 arm64, WebKit 26.6 from Playwright 1.63.0 and WebKit 27.2 from both 1.65.2
  and 1.66.0 decoded the same 8 × 8 [24-bit sRGB V4 BMP](../../lib/media/__tests__/bmpFixtures.ts).
  Each showed eight colors across the first row. The older macOS refusal in the
  [media record](../../lib/commcare/surface/media-formats.json) could not be reproduced on this host,
  even with the recorded Playwright version. This evidence establishes no new guarantee for HQ,
  Android or other Web Apps clients. Keep the upload refusals for unsupported variants and check
  every pixel of the generated 1-bit, 4-bit and V5 images in Chromium and WebKit.
- [Testcontainers and its PostgreSQL module 12.2.2 to 12.2.3](https://github.com/testcontainers/testcontainers-node/releases/tag/v12.2.3)
  replace Archiver with tar-stream. Remove the override scoped to Testcontainers 12.2.2 and
  archiver-utils 5.0.2. Keep the digest-pinned Postgres image, real migrations, per-test databases and
  explicit pool teardown.
- [fast-check 4.11.0 to 4.11.1](https://github.com/dubzzz/fast-check/releases/tag/v4.11.1) fixes cloning
  of adapted random generators. Nova's existing seeds, shrinking and coverage thresholds stay in place.
  [Lefthook 2.3.2 to 2.3.3](https://github.com/evilmartians/lefthook/releases/tag/v2.3.3) preserves
  Nova's staged path handling and approved binary installation.
  [tsx 4.23.15 to 4.23.16](https://github.com/privatenumber/tsx/releases/tag/v4.23.16) changes shared
  temporary cache cleanup. Keep the existing Node conditions and script entry points.

## Security resolutions and remaining exposure

The production audit returned no findings. The full npm audit reported two high entries for a single
development advisory. The registry result covers this lock and has separate limits for code bundled by a
publisher.

- [Undici 7.30.5](https://github.com/nodejs/undici/releases/tag/v7.30.5) on December 4 includes the
  [7.30.4 security fixes](https://github.com/nodejs/undici/releases/tag/v7.30.4). The provider utilities
  inside Workflow accept `^7.28.0` and move from 7.30.2. The shadcn CLI accepts `^7.30.1` and moves from
  7.30.1. The registry and dotenvx already resolve 7.30.5. Keep 8.14.1 at the root.
- Sentry's bundler plugins accept `glob@^14.0.6`.
  [Glob 14.0.9](https://github.com/isaacs/node-glob/releases/tag/v14.0.9) from December 8 replaces
  14.0.6 and corrects the
  [stale bundled matcher](https://github.com/isaacs/node-glob/security/advisories/GHSA-hp5p-9wvv-f553).
  Its default export contains Minimatch 11.0.10 in place of 11.0.5. Changing the lock alone cannot
  update those bytes.
- The separately resolved [Minimatch 11.0.15](https://github.com/isaacs/minimatch/releases/tag/v11.0.15)
  replaces 11.0.10, including for the TypeScript project reader. The remaining changes are
  nonrecursive-glob-match 1.1.0 to 1.1.4, brace-expansion 5.0.12 to 5.0.13 and path-scurry 3.0.0 to
  3.0.2. Those fixes cover matcher work, expansion limits and symlink handling. The matcher updates
  shipped December 17, brace expansion on November 11 and path-scurry on November 29.
- The [proof client review](proof-artifact-dependencies-2026-12-26.md) links the corresponding
  advisories and describes why that separate build uses `glob/raw`. In Nova's build the bundler plugins
  use build paths and configured patterns. No app expression or user pattern is passed through them.
  Glob 15 is outside the parent's range. Its recent child exclusion fix and the December 25 matcher
  patches are inside the cooldown. Keep these paths under review with future compatible releases.
- The [Zod collection advisory](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) remains on
  `agent-react-devtools@0.4.0 → zod@3.25.76`. The root is 4.6.7. Both the
  [pinned profiler](https://registry.npmjs.org/agent-react-devtools/0.4.0) and
  [0.5.0](https://registry.npmjs.org/agent-react-devtools/0.5.0) request `^3.24.0`. The fix starts at
  4.6.6. No patched v3 was available on the review date. Nova uses the profiler only in its
  authenticated local development harness. The shipped profiler code showed no runtime import of Zod or
  the MCP SDK. Retain the audited pin and hardening until a compatible fix is available. A forced v4
  resolution violates its supported range and npm's suggested 0.0.0 downgrade loses the audited
  implementation.
