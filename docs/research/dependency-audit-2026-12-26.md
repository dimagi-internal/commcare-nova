# Nova dependency review, 2026-12-26

The original six proposals and the replacement weekly group share the December 26 audit window. The
[security review](dependency-security-audit-2026-12-26.md) covers the two advisory PRs in
[#1066](https://github.com/dimagi-internal/commcare-nova/pull/1066). The remaining updates fit one
install and one set of compatibility checks.

| Proposal | Reviewed commit | Disposition |
| --- | --- | --- |
| [#1059](https://github.com/dimagi-internal/commcare-nova/pull/1059) | [`a693a9eb0`](https://github.com/dimagi-internal/commcare-nova/commit/a693a9eb0008a09e08423e396dc58bbb0a8d2851) | Replace the Android workflow's Gradle installer. Keep Gradle 8.14.4. |
| [#1060](https://github.com/dimagi-internal/commcare-nova/pull/1060) | [`87dfa0f00`](https://github.com/dimagi-internal/commcare-nova/commit/87dfa0f00c5465ab25a668b7d1302578d81d3461) | Keep the first weekly group's fixes, including fast-check, and take newer versions where #1068 supersedes them. |
| [#1061](https://github.com/dimagi-internal/commcare-nova/pull/1061) | [`36e56d977`](https://github.com/dimagi-internal/commcare-nova/commit/36e56d9773d7baf1b3c36d1980b1f430166e1040) | Install Fumadocs Core 17.0.3 with UI 17.0.3. |
| [#1062](https://github.com/dimagi-internal/commcare-nova/pull/1062) | [`b72004d02`](https://github.com/dimagi-internal/commcare-nova/commit/b72004d0239e5865b50c592f3d79410e83c9c23c) | Install Fumadocs UI 17.0.3 with its exact Core peer. |
| [#1063](https://github.com/dimagi-internal/commcare-nova/pull/1063) | [`c3b59786f`](https://github.com/dimagi-internal/commcare-nova/commit/c3b59786f33462932496ee3eb129eeb1c1e0a47e) | Use the proposed postcss-selector-parser 7.2.1 resolution in #1066. |
| [#1064](https://github.com/dimagi-internal/commcare-nova/pull/1064) | [`fc790cdf8`](https://github.com/dimagi-internal/commcare-nova/commit/fc790cdf805a05075712ce1c9cfe061f4f67d0d6) | Use the proposed Hono 4.13.28 resolution in #1066. |
| [#1068](https://github.com/dimagi-internal/commcare-nova/pull/1068) | [`7b3704ffd`](https://github.com/dimagi-internal/commcare-nova/commit/7b3704ffd4e23bcca8655fcf2130f3cb0ff2c9d7) | Match all 63 proposed versions. The first pass already included 17. The other 46 received a second consumer review. |

The npm comparison starts at `38bed6b0f`. Changes to the security branch are preserved. The review
checked the published packages against their lockfile integrity values, compared manifests, declarations
and executed code, then traced the changes through Nova's imports and generated builds. Verification
used Node 24.21.0 and npm 12.0.2. The [update policy](../../.github/dependabot.yml) allows five days for
routine releases and three for patches. The Node type major, Workflow 2 exclusion, audited profiler
pins, existing React peer overrides and strict install-script policy stay in place.
At the time #1068 opened, all 63 releases, the two Core and UI releases and fast-check met their
respective cooldowns according to the npm registry's publication timestamps.

## How the resolutions fit together

- [Fumadocs Core and UI 16.20.1 to 17.0.3](https://github.com/fuma-nama/fumadocs/releases/tag/fumadocs@17.0.3)
  need the same release. The older MDX peer excludes Core 17.
  [MDX 16.1.4](https://github.com/fuma-nama/fumadocs/releases/tag/fumadocs-mdx@16.1.4) accepts
  both Core majors. This explains the two standalone install failures. The paired update promotes the
  existing Base UI dependencies into the production graph and drops the unused Radix, Ramka and Shiki
  branches. Nova still uses its own Radix packages. After #1066 merged, Dependabot closed #1060 and
  refreshed both proposals from [17.0.1](https://github.com/fuma-nama/fumadocs/releases/tag/fumadocs@17.0.1)
  to the December 20 release. The installed pair matches both refreshed tarball integrity values.
- Nova takes MDX from 16.0.1 through
  [16.1.5](https://github.com/fuma-nama/fumadocs/releases/tag/fumadocs-mdx@16.1.5) to
  [16.1.6](https://github.com/fuma-nama/fumadocs/releases/tag/fumadocs-mdx@16.1.6). The folder glob fix
  concerns explicit macro includes. The dev server fix concerns Vite on Workers. Nova's Next build
  [loads the docs directory](../../lib/docs/source.ts) with `defineDocs`.
- [strtok3 10.8.0 to 10.10.1](https://github.com/Borewit/strtok3/compare/v10.8.0...v10.10.1) supplies
  the public tokenizer Nova imports directly. Its new validation and decoding helpers preserve that
  interface. Keep the React type override aligned and drop the obsolete Testcontainers override.
- In addition to the reviewed groups and their peers, keep seven security resolutions. Two are nested
  Undici copies and five belong to Glob. The security updates in #1066 remain intact. The compiler
  migration below removes one experimental compiler and its seven platform binaries.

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
- [11.28](https://github.com/getsentry/sentry-javascript/releases/tag/11.28.0) and
  [11.29](https://github.com/getsentry/sentry-javascript/releases/tag/11.29.0) separate
  [Node runtime code from build plugins](https://github.com/getsentry/sentry-javascript/pull/27529)
  and refine [streamed attempt](https://github.com/getsentry/sentry-javascript/pull/27463) and
  [operation status](https://github.com/getsentry/sentry-javascript/pull/27519) reporting. Nova keeps
  its own accounting. The SDK [reports upstream tunnel failures](https://github.com/getsentry/sentry-javascript/blob/11.29.0/packages/core/src/utils/tunnelForward.ts)
  as 502 and local tunnel failures as 500. Keep the host and method restrictions on the tunnel.
- A filename can appear in a button label and a Markdown code fence can set a CSS class. Use
  [DOM attribute masking](https://github.com/getsentry/sentry-javascript/pull/27497) for click and
  input breadcrumbs. Drop the component name that
  [the integration copies separately](https://github.com/getsentry/sentry-javascript/blob/11.29.0/packages/browser/src/integrations/breadcrumbs.ts).
  [Web Vitals](https://github.com/getsentry/sentry-javascript/blob/11.29.0/packages/browser-utils/src/web-vitals/spans.ts)
  read the page separately. Filter selectors, element IDs and image URLs from streamed spans while
  retaining their numeric measurements.
- [Replay](https://github.com/getsentry/sentry-javascript/blob/11.29.0/packages/replay-internal/src/integration.ts)
  has its own DOM snapshots and click paths. Keep its default text, input, media and attribute
  protections. Mask authored field names, reference carriers and Preview case identifiers too.
  Keep links and rich editors as layout boxes in snapshots because destinations can contain
  case data and Replay processes addresses before masking attributes. Keep the interaction's
  category and node identity in place of its selector. The
  [Chromium cases](../../e2e/tests/browser/sentry-breadcrumbs.spec.ts) exercise error breadcrumbs
  and synthetic measurement spans with reporting disabled and collect Replay in memory.
  A direct visit or navigation to a case exposes its address in the recording and its metadata.
  The [event processor](https://docs.sentry.io/platforms/javascript/enriching-events/event-processors/)
  rejects those together, including later recording segments in the same page. DOM masking alone
  cannot edit the recorder's initial URL. See the [SDK privacy options](https://docs.sentry.io/platforms/javascript/session-replay/privacy/).
- The standalone probe boots the generated instrumentation with a local transport. It checks release and
  frame identity, preserves diagnostic fields, and refuses synthetic cookies and identifying header and
  query values in captured events. The full Linux image check belongs to PR CI.

## Generation, metering and chat

- [ai 7.1.4 to 7.1.20](https://github.com/vercel/ai/releases/tag/ai@7.1.20),
  [@ai-sdk/openai 4.0.133 to 4.0.144](https://github.com/vercel/ai/releases/tag/@ai-sdk%2Fopenai@4.0.144)
  and [@ai-sdk/react 4.0.200 to 4.0.216](https://github.com/vercel/ai/releases/tag/@ai-sdk%2Freact@4.0.216)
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
- The SDK can emit a step boundary after a provider interrupts a tool input. The
  [chat route](../../app/api/chat/route.ts) holds that boundary until the interrupted parts close
  so a refresh during the retry sees a complete saved step. A clean pause still keeps its unanswered
  question. The [replay filter](../../lib/chat/hydratedStepFilter.ts) also recognizes late cleanup in
  old streams by part ID. The tests check the durable chunk order and the stored message against a
  local Responses peer, then exercise a cold client with the earlier ordering.
  A question from a failed step closes without asking for an answer.
  An interrupted hosted tool search stays visible in the transcript. Only a complete
  search and its result can travel together on the next model request.
  If the projection drops a tool, it also drops the reasoning immediately preceding it
  while keeping the separate reasoning that belongs to a later answered question.
- The [model-aware options](https://github.com/vercel/ai/releases/tag/ai@7.1.8) and
  [cache breakpoint filter](https://github.com/vercel/ai/releases/tag/@ai-sdk%2Fopenai@4.0.136) retain
  the current strictness, compaction, encrypted reasoning and cache requests. Provider 4.0.43 and
  [provider-utils 5.0.99](https://github.com/vercel/ai/blob/ai@7.1.20/packages/provider-utils/CHANGELOG.md)
  supply those types. The latter updates JSON helpers and URL handling.
  [Durable tool metadata](https://github.com/vercel/ai/releases/tag/@ai-sdk%2Fprovider-utils@5.0.94) is
  for SDK-managed execution. Nova records tool outcomes itself.
- The [updated stream implementation](https://github.com/vercel/ai/blob/ai@7.1.20/packages/ai/src/generate-text/stream-text.ts)
  shares a drain across result getters. Nova joins their promises even on failure. The SDK
  [consumes pending tool calls once](https://github.com/vercel/ai/blob/ai@7.1.20/packages/ai/src/generate-text/execute-tools-from-stream.ts)
  across repeated finishes. Missing completion still interrupts the turn. The provider's updated
  client-side search termination leaves Nova's hosted search and deferred tools unchanged.
  Nova's stream does not emit `reset-step`.
- [Gateway 4.0.180](https://github.com/vercel/ai/blob/ai@7.1.20/packages/gateway/CHANGELOG.md)
  uses [Vercel OIDC 6.0.4](https://github.com/vercel/vercel/blob/main/packages/oidc/CHANGELOG.md)
  with plain JSON for CLI state. The transitive [AI SDK MCP client 2.0.122](https://github.com/vercel/ai/blob/ai@7.1.20/packages/mcp/CHANGELOG.md)
  narrows retries and raises its cross-spawn minimum, met by 7.1.2. Nova connects directly to OpenAI.

## Authentication and MCP

- [Better Auth 1.7.30 to 1.7.31](https://github.com/better-auth/better-auth/releases/tag/v1.7.31)
  keeps Core, API keys, CIMD, MCP and the OAuth provider aligned. The
  [authorization server metadata](https://github.com/better-auth/better-auth/blob/v1.7.31/packages/oauth-provider/src/metadata.ts)
  now advertises public token revocation. The [discovery test](../../lib/auth/__tests__/discovery.postgres.test.ts)
  requires public exchange and revocation and excludes anonymous introspection. Existing tests exercise
  revocation itself. Keep the live session and actor checks alongside stricter
  [compact cookie reads](https://github.com/better-auth/better-auth/blob/v1.7.31/packages/better-auth/src/cookies/index.ts).
  The [adapter](https://github.com/better-auth/better-auth/blob/v1.7.31/packages/kysely-adapter/src/query-builders.ts)
  escapes search wildcards. Nova's admin queries use their own SQL. The storage schema stays the same.
- The MCP [server](https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/@modelcontextprotocol%2Fserver@2.6.0),
  [core](https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/@modelcontextprotocol%2Fcore@2.6.0)
  and [test client](https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/@modelcontextprotocol%2Fclient@2.6.0)
  move together from 2.5.0 to 2.6.0. The SDK returns
  [invalid parameters](https://github.com/modelcontextprotocol/typescript-sdk/pull/2492) for malformed
  protocol arguments. Nova retains its own tool error handling, request size limit, per-caller server
  and OAuth challenges. A session closed during a challenge stops dispatch. Clients now receive
  [the final progress notification](https://github.com/modelcontextprotocol/typescript-sdk/pull/2967)
  even when delivered together with the result. The HQ workflows use those notifications.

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
  dropping markup. Render Android text runs separately so a dropped tag cannot join text into a
  reference marker. Keep raw HTML inert, external image requests disabled and the existing link policies.
  [Code fences can supply HTML attributes](https://github.com/quantizor/markdown-to-jsx/blob/markdown-to-jsx@9.12.0/lib/src/react.tsx#L119-L131)
  independently of the raw HTML option. Chat and both Preview platforms render just the code.
  The renderer already supplies [table keys](https://github.com/quantizor/markdown-to-jsx/pull/859), so
  the local table wrappers can go.
- [file-type 22.3.0 to 22.4.0](https://github.com/sindresorhus/file-type/releases/tag/v22.4.0) refines
  AIFF and cpio detection. Neither format is admitted. Nova passes its own tokenizer to the detector.
  [token-types 6.2.1](https://github.com/Borewit/token-types/compare/v6.1.2...v6.2.1) keeps the public
  package entry and [tokenizer-token 1.0](https://github.com/Borewit/tokenizer-token/releases/tag/v1.0.0)
  retains both token interfaces.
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
- [13.6.1 through 13.6.4](https://github.com/Borewit/music-metadata/compare/v13.6.0...v13.6.4)
  improve MPEG resynchronization, WAV recovery and fragmented MP4 durations. The new
  [metadata and warning limits](https://github.com/Borewit/music-metadata/releases/tag/v13.6.2)
  complement Nova's 64 MiB allocation limit and timeout. The
  [new format-specific trailer reads](https://github.com/Borewit/music-metadata/pull/3103) remove
  an import cycle. Removing the [reader's Node entry rule](../../proof/reader/build.mjs) still
  dropped parser initialization in the bundle and broke the retained media reads. Keeping the rule
  reproduced every answer for `hq-media`, `hq-large-media` and `starter-health`.

## Builder and Preview

| Package | Consumer decision |
| --- | --- |
| Atlaskit [drag and drop 4.0.2](https://github.com/atlassian/pragmatic-drag-and-drop/blob/main/packages/core/CHANGELOG.md), [auto-scroll 3.2.3](https://github.com/atlassian/pragmatic-drag-and-drop/blob/main/packages/auto-scroll/CHANGELOG.md) and [hitbox 3.0.1](https://github.com/atlassian/pragmatic-drag-and-drop/blob/main/packages/hitbox/CHANGELOG.md) | Auto-scroll 3.2.2 introduced a weak map. The latest patches change type imports and comments. The form list releases registrations and limits vertical scrolling to field drags. |
| [React Virtual 3.14.34 to 3.15.4](https://github.com/TanStack/virtual/releases/tag/%40tanstack%2Freact-virtual%403.15.4) and [Virtual Core 3.20.0 to 3.22.2](https://github.com/TanStack/virtual/blob/main/packages/virtual-core/CHANGELOG.md#3222) | Use the new [key type](https://github.com/TanStack/virtual/releases/tag/@tanstack%2Freact-virtual@3.15.0) to keep the virtualizer, stored measurements and scroll restoration on the same string identities. The core improves resize work and reattachment. Section navigation still needs estimates for unmeasured rows. |
| [TanStack Table 9.3.1 to 9.3.7](https://github.com/TanStack/table/blob/main/packages/table-core/CHANGELOG.md#937) | The [admin table](../../app/(app)/(site)/admin/user-table.tsx) registers named comparators in place of the deprecated registry. Automatic sorting uses text, natural order and numeric comparisons. Last active requests date sorting. [React Store 0.11.4](https://github.com/TanStack/store/blob/main/packages/react-store/CHANGELOG.md) uses the current selector API with Store 0.11.3. |
| [Base UI 1.9.0 to 1.10.0](https://github.com/mui/base-ui/releases/tag/v1.10.0) and [Reselect 5.4.0](https://github.com/reduxjs/reselect/releases/tag/v5.4.0) | Base UI fixes controlled query updates, highlighting, portal dismissal and focus return. Both versions leave radio menus open by default. In the new version, opening a Search confirmation left its menu open underneath. Set [closeOnClick](https://base-ui.com/react/components/menu) for every single-choice menu in the Search field inspector. Check Cancel, reopening, selection and keyboard focus in Chromium. Keep multi-setting menus open. |
| [Radix dropdown and menu 2.3.1](https://github.com/radix-ui/primitives/blob/main/packages/react/menu/CHANGELOG.md) and [Popover 1.4.1](https://github.com/radix-ui/primitives/blob/main/packages/react/popover/CHANGELOG.md) | Nested portals keep their accessible ancestry. The editor still protects toolbar focus and uses the default placement behavior. |
| [Lezer LR 1.4.13 to 1.4.14](https://code.haverbeke.berlin/lezer/lr/src/commit/94fbb21462d0b283f9b81cd6d908e3d7dc1087a1/CHANGELOG.md) | The skipped-node context and dialect changes leave the XPath parser's external tokenizers and CodeMirror configuration intact. No named dialect or generated grammar change is needed. |
| [Radix controllable state 1.3.3 to 1.3.4](https://github.com/radix-ui/primitives/pull/4392) | The hook's runtime dependencies on warning and development utilities are unchanged. Its adjacent [ARIA utility update](https://github.com/radix-ui/primitives/pull/4387) does not own the new docs dialog. Keep the existing reasoning disclosure state. |
| [Immer 11.2.14 to 11.2.26](https://github.com/immerjs/immer/compare/v11.2.14...v11.2.26) | [Nested snapshots](https://github.com/immerjs/immer/releases/tag/v11.2.19) and [draft recovery](https://github.com/immerjs/immer/releases/tag/v11.2.25) improve. Only outer producers freeze automatically. Keep explicit settlement of nested edits before publishing to subscribers. |
| [Zustand 5.1.1](https://github.com/pmndrs/zustand/releases/tag/v5.1.1) | The stale hydration fix applies to persistent stores. Document, session and Preview state use subscriptions and selectors without that middleware. |
| [UIW React CodeMirror, themes and basic setup 4.25.15](https://github.com/uiwjs/react-codemirror/releases/tag/v4.25.15) | The installed CommonJS, ESM and declarations Nova imports are unchanged. The link fix belongs to a separate extension. |
| [Motion 15.0.2 to 15.0.3](https://github.com/motiondivision/motion/blob/v15.0.3/CHANGELOG.md#1503-2026-12-11) | Use the matching Framer Motion and Motion DOM releases with the current React imports. Keep layout cancellation, reduced motion and explicit exit ownership. |
| [DayPicker 10.0.2 to 10.0.3](https://github.com/gpbl/react-day-picker/releases/tag/v10.0.3) | The standard grid, stable buttons and worker locale remain appropriate. The updated timezone dependency floor is already met. |
| [tw-animate-css 1.4.0 to 1.5.0](https://github.com/Wombosvideo/tw-animate-css/releases/tag/v1.5.0) | The global stylesheet still resolves the CSS export. Updated slide and height rules need no new utilities in Nova's templates. |
| [Iconify Tabler 2.0.13 to 2.0.17](https://www.npmjs.com/package/@iconify-icons/tabler/v/2.0.17) | All 220 distinct imports resolve. From [3.59](https://github.com/tabler/tabler-icons/releases/tag/v3.59.0) through [3.61](https://github.com/tabler/tabler-icons/releases/tag/v3.61.0), only the History icon in the chat sidebar changes among those imports. Keep the same view box and offline rendering. |
| [React declarations 19.3.3 to 19.3.4](https://github.com/DefinitelyTyped/DefinitelyTyped/commit/08e6867b99808cb8730702aa549eac3796a0544e) | The AutoFill template was reformatted. Keep the exact dependency and override synchronized with each other. |

The 37 installed [Tiptap packages move together to 3.35.3](https://github.com/ueberdosis/tiptap/releases/tag/v3.35.3),
including the exact Mention and Suggestion peers. ProseMirror stays fixed. The three reference editors
use [Mention's current text and HTML hooks](https://github.com/ueberdosis/tiptap/blob/v3.35.3/packages/extension-mention/src/mention.ts#L240-L276)
and leave the visible reference to Nova's own node. Tiptap's
[suggestion handler](https://github.com/ueberdosis/tiptap/blob/v3.35.3/packages/suggestion/src/plugin/props.ts)
respects composition, but Nova receives some keys earlier. Keep the browser's default action while
the event or editor reports composition. The [browser cases](../../e2e/tests/app/prose-references.spec.ts)
simulate these events and verify ordinary selection and dismissal afterward. They do not exercise
an operating system input method. Nova's codec still uses tiptap-markdown 0.9.0.

## Development and build tools

- [TypeScript 7.0.2 to 7.1.2](https://github.com/microsoft/TypeScript/releases/tag/v7.1.2)
  moves the compiler [package exports](https://github.com/microsoft/TypeScript/blob/v7.1.2/packages/typescript/package.json).
  The six source guards use [one compiler](../../__tests__/helpers/typescriptSources.ts) through
  `typescript/ast`, `typescript/fs` and `typescript/sync`. An in-memory snapshot parses just the
  supplied files, rejects syntax errors and disposes of both snapshot and compiler on exit.
  Preview still erases types and lowers JSX with esbuild. The parser handles regular expressions
  and template substitutions directly, replacing the ad hoc scanner and July preview dependency.

- [Biome 2.6.10 to 2.6.11](https://github.com/biomejs/biome/releases/tag/%40biomejs%2Fbiome%402.6.11)
  changes where short union aliases fit. A separate formatting commit contains all 207 joins in 188
  files. Parsed TypeScript and JSX, including comment text, matched after excluding locations and
  formatting metadata. [2.6.12](https://github.com/biomejs/biome/releases/tag/%40biomejs%2Fbiome%402.6.12)
  keeps the CLI aligned with the platform binaries. Existing promise checks and warnings as errors
  remain in force.
- [Playwright 1.65.2 to 1.66.0](https://github.com/microsoft/playwright/releases/tag/v1.66.0) moves to
  Chromium 160. The XPath harness uses the page predicate, the accessibility checks inspect roles and
  names, and Nova's session fixtures set the cookie path explicitly. The editor proof supplies the root
  origin. [1.66.1](https://github.com/microsoft/playwright/releases/tag/v1.66.1) then moves the
  [browser pins](https://github.com/microsoft/playwright/blob/v1.66.1/packages/playwright-core/browsers.json)
  to Chromium 161 and WebKit 27.2 revision 2413 on this Mac. No snapshot, cookie default or retry
  setting needed relaxation.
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
  explicit pool teardown. The [tar-fs 3.1.5](https://github.com/mafintosh/tar-fs/blob/v3.1.5/index.js#L410-L420)
  change treats a backslash as a filename character on POSIX. Only Testcontainers and Dockerode use it.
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
