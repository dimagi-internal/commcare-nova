import { z } from "zod";
import { mediaAssetIdSchema } from "@/lib/domain/multimedia";
import {
	type AttachmentRef,
	attachmentHeader,
	type NovaUIMessage,
} from "./attachmentRefs";

export interface IncomingSourceReference {
	readonly messageId: string;
	readonly ref: AttachmentRef;
}

/** Stored message identities keep their historical sources. Every newly
 * supplied reference, including a question reply or several client messages,
 * must be admitted before that request can claim a run. */
export function incomingSourceReferences(
	messages: readonly NovaUIMessage[],
	previous: readonly NovaUIMessage[],
): IncomingSourceReference[] {
	const stored = new Map(
		previous.map((message) => [
			message.id,
			message.metadata?.attachments ?? [],
		]),
	);
	return messages.flatMap((message) =>
		(message.metadata?.attachments ?? [])
			.filter(
				(ref) =>
					!stored
						.get(message.id)
						?.some(
							(old) => old.assetId === ref.assetId && old.kind === ref.kind,
						),
			)
			.map((ref) => ({ messageId: message.id, ref })),
	);
}

export const sourceAdmissionRejectionSchema = z.object({
	code: z.literal("source_not_admitted"),
	error: z.string(),
	references: z.array(
		z.object({ messageId: z.string(), assetId: mediaAssetIdSchema }),
	),
});

export class SourceAdmissionRejectionError extends Error {
	readonly name = "SourceAdmissionRejectionError";
	constructor(
		readonly rejection: z.infer<typeof sourceAdmissionRejectionSchema>,
	) {
		super(rejection.error);
	}
}

/** A retry edits only rejected references. Preserve the original history,
 * even if an earlier turn attached the same file. */
export function retrySourceMessages(
	messages: readonly NovaUIMessage[],
	rejection: z.infer<typeof sourceAdmissionRejectionSchema>,
	action:
		| "remove"
		| ReadonlyMap<string, Pick<AttachmentRef, "title" | "summary">>,
): NovaUIMessage[] {
	return messages.map((message) => {
		if (!message.metadata?.attachments) return message;
		const attachments = message.metadata.attachments.flatMap((ref) => {
			if (
				!rejection.references.some(
					(item) =>
						item.messageId === message.id && item.assetId === ref.assetId,
				)
			)
				return [ref];
			if (action === "remove") return [];
			const header = action.get(ref.assetId);
			return header ? [{ ...ref, ...attachmentHeader(header) }] : [ref];
		});
		return { ...message, metadata: { ...message.metadata, attachments } };
	});
}
