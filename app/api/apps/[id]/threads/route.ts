/**
 * Chat threads API: the conversation list for an app.
 *
 * GET /api/apps/{id}/threads: thread METAS (no transcripts), most recently
 * active first. The thread switcher's list read; full transcripts load per
 * thread via `/api/apps/{id}/threads/{threadId}`.
 *
 * Requires an authenticated session and Project membership (view) on the app,
 * checked before and after loading the list.
 */

import { ApiError, handleApiError } from "@/lib/apiError";
import { requireSession } from "@/lib/auth-utils";
import { readAuthorizedConversation } from "@/lib/db/conversationRead";
import { listThreadMetas } from "@/lib/db/threads";

export async function GET(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	try {
		const session = await requireSession(req);
		const { id } = await params;
		const target = { kind: "app", appId: id } as const;
		const { value: threads } = await readAuthorizedConversation(
			target,
			session.user.id,
			() => listThreadMetas(target),
		);
		return Response.json(
			{ threads },
			{ headers: { "Cache-Control": "private, no-store" } },
		);
	} catch (err) {
		const response = handleApiError(
			err instanceof Error ? err : new ApiError("Failed to load threads", 500),
		);
		response.headers.set("Cache-Control", "private, no-store");
		return response;
	}
}
