import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";

const run = promisify(execFile);
const loader = createRequire(import.meta.url).resolve("tsx");
const buildId = "00000000-0000-0000-0000-000000000001";

// Load the real MDX and Sentry wrappers in a fresh process. The SDK discovers
// credentials relative to the working directory and can change process.env.
const compile = `
import { createRequire } from "node:module";
import { join } from "node:path";
const file = process.argv[1];
const config = createRequire(file)(file).default;
const dir = process.cwd();
if (process.env.TURBOPACK === "0") {
  config.webpack({ module: { rules: [] }, plugins: [], entry: {} }, {
    config, dir, dev: false, isServer: false, defaultLoaders: { babel: {} }
  });
}
await config.compiler?.runAfterProductionCompile?.({ projectDir: dir, distDir: join(dir, ".next") });
console.log(JSON.stringify({
  hasToken: Boolean(process.env.SENTRY_AUTH_TOKEN),
  browserMaps: config.productionBrowserSourceMaps ?? false,
  debugIds: config.turbopack?.debugIds,
  release: config.env?._sentryRelease
}));
`;

test.each(["direct", "deferred", "webpack"])(
	"%s Next compilation leaves Sentry publishing to the build script",
	async (mode) => {
		const directory = mkdtempSync(join(tmpdir(), "nova-sentry-build-"));
		const requests: string[] = [];
		const server = createServer((request, response) => {
			requests.push(`${request.method} ${request.url}`);
			request.resume();
			response.writeHead(403).end();
		});
		try {
			server.listen(0, "127.0.0.1");
			await once(server, "listening");
			const address = server.address();
			if (!address || typeof address === "string")
				throw Error("Missing local port");
			const url = `http://127.0.0.1:${address.port}`;
			writeFileSync(
				join(directory, ".env.sentry-build-plugin"),
				`SENTRY_AUTH_TOKEN=synthetic-token\nSENTRY_URL=${url}\n`,
			);
			mkdirSync(join(directory, ".next/static"), { recursive: true });
			const deferred = mode === "deferred";
			const { stdout } = await run(
				process.execPath,
				[
					"--import",
					loader,
					"--input-type=module",
					"--eval",
					compile,
					resolve("next.config.ts"),
				],
				{
					cwd: directory,
					env: {
						PATH: process.env.PATH,
						HOME: directory,
						NODE_ENV: "production",
						TURBOPACK: mode === "webpack" ? "0" : "1",
						SENTRY_AUTH_TOKEN: "",
						SENTRY_URL: url,
						SENTRY_RELEASE: "ambient",
						SENTRY_CLI_NO_TELEMETRY: "1",
						SENTRY_CLI_NO_UPDATE_CHECK: "1",
						NOVA_BUILD_ID: deferred ? buildId : "",
						NOVA_DEFER_SENTRY_UPLOAD: String(deferred),
					},
					timeout: 10_000,
				},
			);
			expect(requests).toEqual([]);
			expect(JSON.parse(stdout)).toEqual({
				hasToken: false,
				browserMaps: deferred,
				...(mode === "webpack" ? {} : { debugIds: true }),
				...(deferred ? { release: buildId } : {}),
			});
		} finally {
			if (server.listening) {
				const closed = once(server, "close");
				server.close();
				server.closeAllConnections();
				await closed;
			}
			rmSync(directory, { recursive: true, force: true });
		}
	},
	15_000,
);
