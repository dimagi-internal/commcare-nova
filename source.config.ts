import type { HighlightsOptions } from "fumadocs-core/highlight/highlights";
import { defineConfig } from "fumadocs-mdx/config";

/* Highlights turns each color name into a reference to a Nova syntax token.
 * Unmapped scopes fall back to the code foreground. The surrounding figure
 * supplies the surface, and both Fumadocs color slots share the dark palette. */
const codeTheme = {
	name: "Nova",
	appearance: "dark",
	cssVariables: {
		prefix: "--nova-code-",
		defaults: { foreground: "var(--nova-code-fg)", background: "transparent" },
	},
	style: {
		foreground: "fg",
		syntax: {
			comment: { color: "sep", font_style: "italic" },
			string: "string",
			number: "number",
			boolean: "number",
			constant: "ref",
			"constant.builtin": "number",
			keyword: "keyword",
			"keyword.operator": "op",
			operator: "op",
			function: "fn",
			tag: "fn",
			variable: "var",
			attribute: "name",
			property: "name",
			type: "name",
			punctuation: "paren",
			"punctuation.bracket": "bracket",
			"punctuation.delimiter": "op",
		},
	},
} satisfies NonNullable<HighlightsOptions["theme"]>;

export default defineConfig({
	mdxOptions: {
		providerImportSource: "@/mdx-components",
		rehypeCodeOptions: {
			themes: { light: codeTheme, dark: codeTheme },
		},
	},
});
