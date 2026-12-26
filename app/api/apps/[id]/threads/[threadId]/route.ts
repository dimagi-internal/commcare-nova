/**
 * One chat thread, transcript included: what the client fetches when the
 * user opens a thread from the list.
 *
 * GET /api/apps/{id}/threads/{threadId}
 *
 * Requires an authenticated session and Project membership (view) on the
 * app; the thread read itself is app-scoped, so a thread id under a
 * different app is a 404 even for a member.
 */

import { ApiError, handleApiError } from "@/lib/apiError";
import { requireSession } from "@/lib/auth-utils";
import { readAuthorizedConversation } from "@/lib/db/conversationRead";
import { loadThread } from "@/lib/db/threads";

export async function GET(
	req: Request,
	{ params }: { params: Promise<{ id: string; threadId: string }> },
) {
	try {
		const session = await requireSession(req);
		const { id, threadId } = await params;
		const target = { kind: "app", appId: id } as const;
		const { value: thread } = await readAuthorizedConversation(
			target,
			session.user.id,
			() => loadThread(target, threadId, session.user.id),
		);
		if (!thread) throw new ApiError("Thread not found", 404);
		return Response.json(
			{ thread },
			{ headers: { "Cache-Control": "private, no-store" } },
		);
	} catch (err) {
		const response = handleApiError(
			err instanceof Error ? err : new ApiError("Failed to load thread", 500),
		);
		response.headers.set("Cache-Control", "private, no-store");
		return response;
	}
}
