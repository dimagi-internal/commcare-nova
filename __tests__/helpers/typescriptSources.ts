import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Node, SourceFile } from "typescript/ast";
import { createFileSystem } from "typescript/fs";
import { API, JsxEmit, ModuleKind, ScriptTarget } from "typescript/sync";

/** Parse only the supplied sources. No type checking, imports, watcher, or
 * dependence on generated Next files; the compiler process is always closed. */
export function withTypeScriptSources<T>(
	sources: Readonly<Record<string, string>>,
	inspect: (parsed: ReadonlyMap<string, SourceFile>) => T,
): T {
	const root = process.cwd();
	const files = Object.entries(sources).map(
		([name, text]) => [path.resolve(root, name), text] as const,
	);
	using api = new API({ cwd: root });
	using snapshot = api.createSnapshot({
		fileSystem: createFileSystem(files),
		createPrograms: [
			{
				rootFiles: files.map(([name]) => name),
				compilerOptions: {
					noResolve: true,
					noLib: true,
					noEmit: true,
					allowJs: true,
					jsx: JsxEmit.Preserve,
					target: ScriptTarget.ESNext,
					module: ModuleKind.ESNext,
				},
			},
		],
	});
	const [program] = snapshot.operation.createdPrograms;
	const parsed = new Map<string, SourceFile>();
	for (const name of Object.keys(sources)) {
		const absolute = path.resolve(root, name);
		const source = program.getSourceFile(absolute);
		if (!source) throw new Error(`Could not parse ${name}`);
		const diagnostics = program.getSyntacticDiagnostics(absolute);
		if (diagnostics.length)
			throw new Error(
				`Invalid syntax in ${name}: ${JSON.stringify(diagnostics)}`,
			);
		parsed.set(name, source);
	}
	return inspect(parsed);
}

export function visitTypeScript(
	node: Node,
	inspect: (node: Node) => void,
): void {
	inspect(node);
	node.forEachChild((child) => visitTypeScript(child, inspect));
}

/**
 * The repository's TypeScript and JavaScript sources under `roots`, keyed by
 * their repository path: every file git tracks or would track (`git ls-files
 * --cached --others --exclude-standard`), so a new file counts before it is
 * staged and nothing `.gitignore` names does (Playwright's reports, build
 * output, caches). The inventory is git's, not a tsconfig's, because tsconfig
 * globs omit dot-directories. A tracked file deleted from the working tree is
 * no source.
 */
export function readTypeScriptSources(
	roots: readonly string[],
	includeTests = false,
): Record<string, string> {
	const listed = execFileSync(
		"git",
		[
			"ls-files",
			"-z",
			"--cached",
			"--others",
			"--exclude-standard",
			"--",
			...roots,
		],
		{ encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
	);
	const sources: Record<string, string> = {};
	for (const file of new Set(listed.split("\0"))) {
		if (
			!/\.[cm]?[jt]sx?$/.test(file) ||
			(!includeTests &&
				(file.split("/").includes("__tests__") ||
					/\.(test|spec)\.[cm]?[jt]sx?$/.test(file)))
		)
			continue;
		try {
			sources[file] = readFileSync(file, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return sources;
}
