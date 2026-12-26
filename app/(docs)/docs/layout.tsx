/**
 * Docs subtree layout. Wraps every page under `app/(docs)/docs/`.
 *
 * `nova-docs` on the wrapper scopes the docs-only background bloom and
 * heading font (see `app/globals.css`). Fumadocs dark tokens come from
 * the `dark` class on `<html>` in the root layout. Nova's violet accent
 * overrides live on `html.dark` so the search dialog and popovers inherit
 * them when Base UI renders them in portals under `<body>`.
 *
 * `DocsProvider` (Fumadocs RootProvider) is mounted here, not in the root layout, so the search
 * popover and link-prefetch behavior only apply on the docs subtree.
 */

import { i18nProvider } from "fumadocs-ui/i18n";
import { DocsLayout } from "fumadocs-ui/layouts/docs";
import type { ReactNode } from "react";
import { DocsProvider } from "@/components/docs/DocsProvider";
import { docsLayoutProps } from "@/lib/docs/layoutProps";
import { DOCS_BASE_URL, source } from "@/lib/docs/source";
import { docsTranslations } from "@/lib/docs/translations";

export default function Layout({ children }: { children: ReactNode }) {
	return (
		<div className="nova-docs min-h-full bg-fd-background text-fd-foreground">
			<DocsProvider
				baseUrl={DOCS_BASE_URL}
				i18n={i18nProvider(docsTranslations)}
			>
				<DocsLayout tree={source.getPageTree()} {...docsLayoutProps}>
					{children}
				</DocsLayout>
			</DocsProvider>
		</div>
	);
}
