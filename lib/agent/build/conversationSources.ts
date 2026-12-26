import "server-only";
import type { UIMessage } from "ai";
import { PlanConflictError } from "@/lib/agent/planning/plan";
import type { SourceDocumentRuntime } from "@/lib/agent/sourceDocuments";
import { includeSelectedSource, loadSourceMaterial } from "@/lib/agent/sources";
import type { NovaUIMessage } from "@/lib/chat/attachmentRefs";
import type { GenerationTarget } from "@/lib/db/generationTargets";
import { loadThreadRetainedSources } from "@/lib/db/threadSources";
import {
	loadThreadSelectedSources,
	selectThreadSource,
} from "@/lib/db/threads";

/** Bind retained evidence and selections to the same authorized thread that
 * owns the transcript and stream, including an app thread resuming a build. */
export async function openBuildConversationSources(
	args: {
		readonly threadTarget: GenerationTarget;
		readonly designSessionId: string;
		readonly threadId: string;
		readonly projectId: string;
		readonly actorUserId: string;
		readonly runId: string;
		readonly holderNonce: string;
		readonly streamId?: string;
		readonly responseMessageId: string;
		readonly messages: readonly UIMessage[];
		readonly signal: AbortSignal;
	},
	boundAppId: string | null,
	prepare?: SourceDocumentRuntime["prepare"],
) {
	const { threadTarget } = args;
	if (
		threadTarget.kind === "app"
			? threadTarget.appId !== boundAppId
			: threadTarget.designSessionId !== args.designSessionId
	)
		throw new PlanConflictError(
			"This conversation belongs to a different build.",
		);
	let source = await loadSourceMaterial({
		retainedSources: await loadThreadRetainedSources(
			threadTarget,
			args.threadId,
			args.projectId,
		),
		projectId: args.projectId,
		messages: args.messages as NovaUIMessage[],
		selectedSources: await loadThreadSelectedSources(
			threadTarget,
			args.threadId,
		),
	});
	const documents: SourceDocumentRuntime = {
		signal: args.signal,
		prepare,
		retained: () =>
			loadThreadRetainedSources(threadTarget, args.threadId, args.projectId),
		selected: async (selected, _requestId, retainedContent) => {
			const snapshot = includeSelectedSource({
				material: source,
				selected,
				retainedContent,
			});
			await selectThreadSource({
				target: threadTarget,
				expectedProjectId: args.projectId,
				actorUserId: args.actorUserId,
				threadId: args.threadId,
				threadType: "build",
				runId: args.runId,
				holderNonce: args.holderNonce,
				streamId: args.streamId ?? args.responseMessageId,
				source: selected,
				retainedContent,
			});
			source = snapshot;
		},
	};
	return {
		documents,
		get material() {
			return source;
		},
	};
}
