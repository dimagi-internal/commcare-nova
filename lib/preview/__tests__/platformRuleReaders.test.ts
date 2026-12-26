/**
 * One rule table: no Preview code chooses a behavior by comparing a
 * platform.
 *
 * Every Preview surface reads one field of `previewPlatformRules(platform)`
 * (`lib/preview/platform.ts`), and the per-platform choices a field cannot
 * hold live in that file and in `engine/previewDevice.ts` (the device's
 * input parse, `serverPreviewDevice`, `withNavigationWidth` and
 * `atNavigationWidth`). This reads
 * every `.ts` and `.tsx` file of Preview, its screens, App Tests and the
 * authoring evaluator and fails on a string literal naming a platform
 * anywhere else, naming the file and line. A new behavior that differs by
 * platform is a rule field, not a comparison.
 *
 * Each file is read as code, never matched as text: esbuild erases its
 * types and turns its JSX into calls (so JSX text and a type's literal
 * union are no false findings), and TypeScript parses the generated JavaScript so comments,
 * regular expressions and template boundaries follow the language grammar.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { transformSync } from "esbuild";
import {
	isNoSubstitutionTemplateLiteral,
	isStringLiteral,
	type SourceFile,
} from "typescript/ast";
import { describe, expect, it } from "vitest";
import {
	visitTypeScript,
	withTypeScriptSources,
} from "@/__tests__/helpers/typescriptSources";
import { PLATFORMS } from "@/lib/domain/platforms";

const ROOT = process.cwd();
const SCANNED = [
	"lib/preview",
	"components/preview",
	"lib/agent/authoring/evaluationContext.ts",
];
const ALLOWED = new Set([
	"lib/preview/platform.ts",
	"lib/preview/engine/previewDevice.ts",
]);

function sourceFiles(path: string): string[] {
	const absolute = join(ROOT, path);
	if (statSync(absolute).isFile()) return [path];
	return readdirSync(absolute).flatMap((name) => {
		const child = `${path}/${name}`;
		if (name === "__tests__" || name === "node_modules") return [];
		if (statSync(join(ROOT, child)).isDirectory()) return sourceFiles(child);
		return /\.tsx?$/.test(name) && !/\.d\.ts$/.test(name) ? [child] : [];
	});
}

function stringLiterals(source: SourceFile): string[] {
	const values: string[] = [];
	visitTypeScript(source, (node) => {
		if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node))
			values.push(node.text);
	});
	return values;
}

function platformLiterals(paths: string[]): string[] {
	const sources = new Map(
		paths.map((path) => [path, readFileSync(join(ROOT, path), "utf8")]),
	);
	const programs = Object.fromEntries(
		Array.from(sources, ([path, text]) => {
			const { code } = transformSync(text, {
				loader: path.endsWith(".tsx") ? "tsx" : "ts",
				jsx: "transform",
				jsxFactory: "h",
				jsxFragment: "Fragment",
				legalComments: "none",
			});
			return [path, code];
		}),
	);
	const platforms: readonly string[] = PLATFORMS;
	return withTypeScriptSources(programs, (parsed) =>
		Array.from(parsed).flatMap(([path, source]) => {
			const lines = sources.get(path)?.split("\n") ?? [];
			return stringLiterals(source)
				.filter((value) => platforms.includes(value))
				.map((value) => {
					const line = lines.findIndex((candidate) =>
						[`"${value}"`, `'${value}'`, `\`${value}\``].some((quoted) =>
							candidate.includes(quoted),
						),
					);
					return `${path}:${line + 1} names the platform "${value}". Read a field of previewPlatformRules(platform) from lib/preview/platform.ts instead, or add the behavior there as a rule field.`;
				});
		}),
	);
}

describe("Preview's platform rule readers", () => {
	it("compare no platform outside the rule table and the device", () => {
		const files = SCANNED.flatMap(sourceFiles).filter(
			(path) => !ALLOWED.has(path),
		);
		expect(files.length).toBeGreaterThan(50);
		expect(platformLiterals(files)).toEqual([]);
	});

	it("finds the literals the rule table itself writes", () => {
		/* The parser sees what it is meant to refuse elsewhere. */
		expect(
			platformLiterals(["lib/preview/platform.ts"]).length,
		).toBeGreaterThan(0);
	});

	it("reads strings inside template substitutions and past a regular expression", () => {
		const code = [
			"const a = `$",
			"{b}'s $",
			"{`in$",
			'{"android"}`} end`; if (c) /"/.test(d); const e = 4 / 2; const f = "web-apps";',
		].join("");
		withTypeScriptSources({ "example.js": code }, (parsed) => {
			expect(Array.from(parsed.values()).flatMap(stringLiterals)).toEqual([
				"android",
				"web-apps",
			]);
		});
	});
});
