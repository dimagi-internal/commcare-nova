"use client";
import { Icon } from "@iconify/react/offline";
import tablerPaperclip from "@iconify-icons/tabler/paperclip";
import {
	type KeyboardEvent,
	useContext,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import {
	PromptInput,
	PromptInputBody,
	PromptInputFooter,
	type PromptInputMessage,
	PromptInputProvider,
	PromptInputSubmit,
	PromptInputTextarea,
	PromptInputTools,
	usePromptInputController,
} from "@/components/ai-elements/prompt-input";
import {
	AssetPreviewDialog,
	type AssetPreviewTarget,
} from "@/components/builder/media/AssetPreviewDialog";
import {
	registerDraftFiles,
	SiteDraftScope,
} from "@/components/builder/media/chatDraftFiles";
import { initialExtractStatus } from "@/components/builder/media/documentExtraction";
import { MediaPickerDialog } from "@/components/builder/media/MediaPickerDialog";
import {
	type ExtractMeta,
	type MediaAssetView,
	olderExtract,
} from "@/components/builder/media/mediaClient";
import { CharCounter } from "@/components/chat/CharCounter";
import { ChatAttachmentBar } from "@/components/chat/ChatAttachmentBar";
import { Button } from "@/components/shadcn/button";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/shadcn/tooltip";
import { CreditAmount } from "@/components/ui/CreditAmount";
import {
	type AttachmentRef,
	attachmentHeader,
	CHAT_ATTACHMENT_KINDS,
} from "@/lib/chat/attachmentRefs";
import { MAX_CHAT_MESSAGE_CHARS } from "@/lib/chat/limits";
import { useReconcilerContext } from "@/lib/collab/context";
import { useCreditBalance } from "@/lib/credits/useCreditBalance";
// `chargeAmount` is the single source of truth for what an action costs, the
// same pure rule the server credit gate charges, so the chip can never display
// a figure that disagrees with the real debit. Client-safe: every import in
// `creditPolicy` is type-only, so it pulls no server data layer into the bundle.
import { chargeAmount } from "@/lib/db/creditPolicy";
import {
	acceptedFormatFor,
	assetKindForMimeType,
	EXTRACTOR_VERSION,
	isDocumentKind,
	isModelReadableImageMimeType,
} from "@/lib/domain/multimedia";
import {
	useAccessPhase,
	useAppId,
	useChatAppReady,
	useProjectId,
	useProjectScopeEpoch,
} from "@/lib/session/hooks";
import { useOptionalBuilderSessionApi } from "@/lib/session/provider";
import { showToast } from "@/lib/ui/toastStore";
import { cn } from "@/lib/utils";

/**
 * Why the assistant can't take an image format the library holds: the chat
 * sends an image under its own MIME, and the model reads PNG, JPEG, GIF and
 * WebP alone (`lib/domain/multimedia.ts::MODEL_READABLE_IMAGE_MIME_TYPES`).
 */
function chatUnavailableReason(mimeType: string): string | undefined {
	if (
		assetKindForMimeType(mimeType) !== "image" ||
		isModelReadableImageMimeType(mimeType)
	) {
		return undefined;
	}
	const label = acceptedFormatFor(mimeType)?.label ?? "these";
	return `The assistant can't read ${label} images yet. A PNG or JPEG of it works.`;
}

function isChatAttachmentKind(
	kind: MediaAssetView["kind"],
): kind is AttachmentRef["kind"] {
	return (CHAT_ATTACHMENT_KINDS as readonly string[]).includes(kind);
}

/** Map a picked library asset to the wire ref the chat sends. The bytes never
 *  ride the request: only this id-keyed pointer, which the server resolves to
 *  the stored extract (documents) or image bytes (vision). */
function toAttachmentRef(asset: MediaAssetView): AttachmentRef {
	if (!isChatAttachmentKind(asset.kind)) {
		throw new Error(`Asset kind ${asset.kind} cannot be attached to chat.`);
	}
	return {
		assetId: asset.id,
		kind: asset.kind,
		filename: asset.displayName ?? asset.originalFilename,
		mimeType: asset.mimeType,
		// Snapshot the extract's header metadata so the transcript chip's preview
		// has it in-band (no fetch). Absent when the doc wasn't extracted yet.
		...attachmentHeader(asset.extract),
	};
}

interface ChatInputProps {
	threadId?: string;
	unlisted?: boolean;
	history?: readonly { thread_id: string }[];
	answerHasFile?: (id: string) => boolean;
	mayRestoreFiles?: boolean;
	/** Send a turn. `attachments` are asset-id refs to files the user picked from
	 *  the file manager; the server resolves each to its extract or image bytes. */
	onSend: (
		message: { text: string; attachments?: AttachmentRef[] },
		restoreDraft: (attachments: readonly AttachmentRef[]) => void,
	) => void;
	/** The composer can't be typed in or submitted. Says nothing about WHY:
	 *  a turn may be in flight, or something else may simply own the screen. */
	disabled?: boolean;
	/** Centered (Idle) card layout vs docked sidebar: drives the input chrome
	 *  (the docked variant gets a top divider). */
	centered?: boolean;
	/** True only for the opening prompt of a brand-new build (centered + nothing
	 *  sent yet). The instant the user sends, the placeholder switches from the
	 *  app description to a change request, before the layout finishes docking. */
	openingPrompt?: boolean;
	/** Reports whether a staged document is still being read (extracted). The
	 *  sidebar lifts this into the activity status so the pre-send wait
	 *  shows the same "Reading your documents" status as the post-send resolve,
	 *  instead of leaving the user with only the attachment chip. */
	onReadingChange?: (reading: boolean) => void;
	/** Build-scoped abort signal for staged documents' extraction reads. Owning
	 *  the read at the build level keeps it running after the chip unmounts on
	 *  send, while still aborting when the build is torn down. */
	extractionAbortSignal?: AbortSignal;
}

/**
 * The chat composer, built on AI Elements `PromptInput`. The typed draft lives
 * in `PromptInputProvider` so the textarea is controlled: the send gate and the
 * character counter derive from the same value the box displays, and no event
 * bookkeeping can let the two disagree (paste, drop, undo, any path that puts
 * text in the box enables the send). THIS component owns the staged
 * attachments: assets the user picks from the media library (file manager),
 * not files staged in the browser. The "+" opens the picker; picked assets
 * show as chips above the textarea and ride the next send as id refs. There is
 * no raw-file path: every attachment is a stored asset Nova reads via its
 * extract (or, for images, its bytes).
 */
export function ChatInput(props: ChatInputProps) {
	return (
		<PromptInputProvider>
			<ChatInputComposer {...props} />
		</PromptInputProvider>
	);
}

function ChatInputComposer({
	threadId,
	unlisted,
	history,
	answerHasFile,
	mayRestoreFiles,
	onSend,
	disabled,
	centered,
	openingPrompt,
	onReadingChange,
	extractionAbortSignal,
}: ChatInputProps) {
	/** Assets staged for the next send (picked from the file manager). */
	const [picked, setPicked] = useState<MediaAssetView[]>([]);
	const [retrying, setRetrying] = useState<ReadonlySet<string>>(new Set());
	/** File-manager dialog open state. */
	const [pickerOpen, setPickerOpen] = useState(false);
	/** Asset currently shown in the preview dialog (`null` = closed). */
	const [previewTarget, setPreviewTarget] = useState<AssetPreviewTarget | null>(
		null,
	);
	/** The one source of truth for the typed draft: the provider's controlled
	 *  value. Everything the footer needs is a pure derivation of it, so the
	 *  send gate is "is there content to send", never "did an event fire". */
	const { textInput } = usePromptInputController();
	const textLength = textInput.value.length;
	const hasText = textInput.value.trim().length > 0;
	const overLimit = textLength > MAX_CHAT_MESSAGE_CHARS;
	const accessPhase = useAccessPhase();
	const scopeEpoch = useProjectScopeEpoch();
	const session = useOptionalBuilderSessionApi();
	const site = useContext(SiteDraftScope);
	const projectId = useProjectId();
	const reconcilerContext = useReconcilerContext();
	const scopeEpochRef = useRef(scopeEpoch);
	scopeEpochRef.current = scopeEpoch;
	const previousScopeEpochRef = useRef(scopeEpoch);
	const visiblePicked =
		previousScopeEpochRef.current === scopeEpoch ? picked : [];
	const emptyDraft = useRef(true);
	emptyDraft.current = !textInput.value && visiblePicked.length === 0;
	const draftThread = useRef({ threadId, unlisted });
	const newChatDraft = useRef<string | undefined>(undefined);
	const drafts = useRef(
		new Map<string, { text: string; picked: MediaAssetView[] }>(),
	);
	const draftProject = useRef(projectId);
	const pendingFiles = useRef<MediaAssetView[]>([]);
	const ownsCurrentProjectScope = () =>
		accessPhase === "authorized" &&
		scopeEpochRef.current === scopeEpoch &&
		draftThread.current.threadId === threadId;
	// History can finish opening another thread immediately after a stale
	// send restores the draft. Keep each thread's composer with its owner.
	useLayoutEffect(() => {
		if (accessPhase === "authorized" && draftProject.current !== projectId) {
			draftProject.current = projectId;
			drafts.current.clear();
			newChatDraft.current = undefined;
		}
		const previous = draftThread.current;
		draftThread.current = { threadId, unlisted };
		const switching = previous.threadId !== threadId;
		if (
			switching &&
			previous.threadId &&
			previousScopeEpochRef.current === scopeEpoch &&
			(textInput.value || picked.length)
		) {
			drafts.current.set(previous.threadId, { text: textInput.value, picked });
			if (previous.unlisted) newChatDraft.current = previous.threadId;
		}
		// A first send can be listed after we leave. New chat is only a
		// shortcut until then. The actual thread ID always owns the draft.
		if (
			newChatDraft.current &&
			history?.some((entry) => entry.thread_id === newChatDraft.current)
		)
			newChatDraft.current = undefined;
		if (!switching) return;
		pendingFiles.current = [];
		const key =
			(threadId && drafts.current.has(threadId)) || !unlisted
				? threadId
				: newChatDraft.current;
		const next =
			key && previousScopeEpochRef.current === scopeEpoch
				? drafts.current.get(key)
				: undefined;
		if (key) drafts.current.delete(key);
		if (key === newChatDraft.current) newChatDraft.current = undefined;
		textInput.setInput(next?.text ?? "");
		setPicked(next?.picked ?? []);
		setPickerOpen(false);
		setPreviewTarget(null);
	}, [
		threadId,
		unlisted,
		history,
		scopeEpoch,
		textInput,
		picked,
		projectId,
		accessPhase,
	]);
	useEffect(() => {
		if (previousScopeEpochRef.current === scopeEpoch) return;
		previousScopeEpochRef.current = scopeEpoch;
		pendingFiles.current = [];
		for (const draft of drafts.current.values()) draft.picked = [];
		/* The provider owns the typed draft and remains mounted. Only stored
		 * Project asset handles and their portaled surfaces are discarded. */
		setPicked([]);
		setRetrying(new Set());
		setPickerOpen(false);
		setPreviewTarget(null);
	}, [scopeEpoch]);
	useEffect(
		() =>
			reconcilerContext?.subscribeProjectScopeReset((nextScopeEpoch) => {
				/* Disown callbacks synchronously with the boundary. Extraction and
				 * upload promises may settle before React commits the epoch render. */
				scopeEpochRef.current = nextScopeEpoch;
				pendingFiles.current = [];
				for (const draft of drafts.current.values()) draft.picked = [];
				setPicked([]);
				setRetrying(new Set());
				setPickerOpen(false);
				setPreviewTarget(null);
			}),
		[reconcilerContext],
	);

	/* Cost-chip data: mirror the server's charge exactly. `useChatAppReady` is
	 * the same derivation `ChatContainer`'s request fields use, and it tracks
	 * the server's app-row-status rule through the session store's
	 * `buildUnfinished` latch: a mid-build send (a paused askQuestions round,
	 * a re-drive) shows the build rate even though the committed modules make
	 * the phase read Ready. `useBuilderIsReady` deliberately does NOT carry
	 * that latch (it answers "is there a usable blueprint", which is true
	 * mid-build), so the chip must not use it. `chargeAmount` owns the
	 * amounts: never hardcode 100/5 here. */
	const appReady = useChatAppReady();
	/* Land chat-attached documents in THIS app's Project so the conversation
	 * resolves them under the same Project (see `resolveAttachments`). */
	const appId = useAppId();
	const cost = chargeAmount(appReady);
	/* Best-effort balance for the tooltip's "credits left this month" line; a null
	 * summary simply omits that line. Default-enabled: the builder always renders
	 * behind auth, so the fetch can't race sign-in here. */
	const { summary } = useCreditBalance();

	// Observe each staged file once for this Project. Switching History
	// cannot abandon a read and accidentally start another on return.
	const staged = new Map(visiblePicked.map((asset) => [asset.id, asset]));
	if (previousScopeEpochRef.current === scopeEpoch) {
		for (const draft of drafts.current.values())
			for (const asset of draft.picked)
				if (!staged.has(asset.id)) staged.set(asset.id, asset);
	}
	// Library and deduplicated uploads can both observe another tab's
	// successful retry or its in-progress read. Never restart our own retry.
	const observedRows = useRef(new WeakSet<MediaAssetView>());
	// The Library can publish a row and the user can choose it before
	// React commits the next render. Inactive drafts have already taken
	// the new result, but the map rendered by the chips still has the old one.
	const currentFile = (id: string) => {
		if (previousScopeEpochRef.current !== scopeEpoch) return;
		const visible = visiblePicked.find((file) => file.id === id);
		if (visible) return visible;
		for (const draft of drafts.current.values()) {
			const saved = draft.picked.find((file) => file.id === id);
			if (saved) return saved;
		}
		return pendingFiles.current.find((file) => file.id === id);
	};
	const observeFile = (asset: MediaAssetView) => {
		const previous = currentFile(asset.id);
		if (!previous || !asset.extract || asset.extract.localFailure)
			return previous ?? asset;
		// A selection or another page can report the same cached row after
		// a retry has already replaced it. Observe each snapshot once.
		if (observedRows.current.has(asset)) return previous;
		observedRows.current.add(asset);
		const current = initialExtractStatus(previous);
		const seen = initialExtractStatus(asset);
		const version = previous.extract?.version ?? EXTRACTOR_VERSION;
		if (
			asset.extract.version < version ||
			olderExtract(asset.extract, previous.extract)
		)
			return previous;
		if (
			asset.extract.version > version ||
			// Another tab can repair missing bytes without a version bump.
			(current === "ready" && (seen === "failed" || seen === "extracting")) ||
			(seen === "ready" &&
				(current !== "ready" ||
					asset.extract.title !== previous.extract?.title ||
					asset.extract.summary !== previous.extract?.summary)) ||
			(seen === "extracting" && current === "failed" && !retrying.has(asset.id))
		) {
			reconcileExtract(asset.id, asset.extract);
			return asset;
		}
		return previous;
	};
	const addPicked = (asset: MediaAssetView) => {
		if (!ownsCurrentProjectScope()) return;
		const selected = observeFile(asset);
		setPicked((cur) =>
			cur.some((a) => a.id === asset.id) ? cur : [...cur, selected],
		);
	};
	const removePicked = (assetId: string) => {
		if (!ownsCurrentProjectScope()) return;
		setPicked((cur) => cur.filter((a) => a.id !== assetId));
		setRetrying((cur) => new Set([...cur].filter((id) => id !== assetId)));
	};
	const removeDeletedFile = (assetId: string) => {
		if (scopeEpochRef.current !== scopeEpoch) return;
		pendingFiles.current = pendingFiles.current.filter(
			(asset) => asset.id !== assetId,
		);
		for (const [key, draft] of drafts.current) {
			draft.picked = draft.picked.filter((asset) => asset.id !== assetId);
			if (!draft.text && !draft.picked.length) drafts.current.delete(key);
		}
		setPicked((cur) => cur.filter((a) => a.id !== assetId));
		setRetrying((cur) => new Set([...cur].filter((id) => id !== assetId)));
	};
	// Eager extraction finishes AFTER a document is staged, so the snapshot picked
	// here has no title/summary yet. When the chip's badge reports completion, fold
	// the fresh extract back in, so the chip preview shows the title/summary right
	// away (not only after a library re-fetch) and the ref sent on submit carries
	// them too (`toAttachmentRef` reads `asset.extract`).
	const reconcileExtract = (assetId: string, extract: ExtractMeta) => {
		if (scopeEpochRef.current !== scopeEpoch) return;
		const update = (a: MediaAssetView) =>
			a.id === assetId && !olderExtract(extract, a.extract)
				? { ...a, extract }
				: a;
		pendingFiles.current = pendingFiles.current.map(update);
		for (const draft of drafts.current.values())
			draft.picked = draft.picked.map(update);
		setRetrying((cur) => new Set([...cur].filter((id) => id !== assetId)));
		setPicked((cur) => cur.map(update));
	};

	// Every Library in this builder can prepare or delete a staged file,
	// including Account → Files while a rejected send is being refreshed.
	useLayoutEffect(() => {
		// Once the assistant has replied the submission is no longer a draft.
		if (!mayRestoreFiles) pendingFiles.current = [];
		if (!session) return;
		return registerDraftFiles(session, scopeEpoch, site, {
			has: (id) =>
				staged.has(id) || pendingFiles.current.some((asset) => asset.id === id),
			inAnswer: (id) => answerHasFile?.(id) ?? false,
			deleted: removeDeletedFile,
			observed: observeFile,
			pending: (id) => pendingFiles.current.find((item) => item.id === id),
			repaired(id, extract) {
				// An interrupted repair blocks this send, but says nothing about
				// the stored file that other conversation drafts are using.
				if (extract.localFailure) return false;
				const pending = pendingFiles.current.find((file) => file.id === id);
				if (olderExtract(extract, pending?.extract)) return false;
				reconcileExtract(id, extract);
				return true;
			},
		});
	});

	// A staged document is "reading" until its extract settles. Derived from
	// `picked` (not the chip badges): a freshly staged doc has no extract yet, and
	// the badge's `onExtracted` folds a ready OR failed terminal status back in via
	// `reconcileExtract`, so once every staged doc is ready/failed, this clears.
	// Reported up so the sidebar can show the "Reading your documents" status.
	const reading = visiblePicked.some(
		(a) =>
			isDocumentKind(a.kind) &&
			(retrying.has(a.id) ||
				(initialExtractStatus(a) !== "ready" &&
					initialExtractStatus(a) !== "failed")),
	);
	const failedSource = visiblePicked.some(
		(a) =>
			isDocumentKind(a.kind) &&
			a.extract?.status === "failed" &&
			!retrying.has(a.id),
	);
	const sourceBlocked = reading || failedSource;
	const sourceNotice = failedSource
		? "I couldn't read a file. You can retry it or remove it before sending."
		: "I'm still reading your files. You can send when they're ready.";
	const onReadingChangeRef = useRef(onReadingChange);
	onReadingChangeRef.current = onReadingChange;
	useEffect(() => {
		onReadingChangeRef.current?.(reading);
	}, [reading]);
	// Reset the signal on unmount (e.g. switching to read-only) so it can't stick on.
	useEffect(() => () => onReadingChangeRef.current?.(false), []);

	// Block the Enter-to-send when over the limit BEFORE PromptInput's submit
	// runs (it resets the textarea immediately): otherwise the over-limit paste
	// the user needs to trim would be wiped, the exact UX we're avoiding. The
	// disabled submit button covers the click path; this covers the keyboard one.
	// Shift+Enter (newline) and IME composition are never blocked.
	const handleTextareaKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		if (
			e.key === "Enter" &&
			!e.shiftKey &&
			!e.nativeEvent.isComposing &&
			(overLimit || sourceBlocked)
		) {
			e.preventDefault();
			showToast(
				"warning",
				sourceBlocked ? "File not ready" : "Message too long",
				sourceBlocked
					? sourceNotice
					: `Trim to ${MAX_CHAT_MESSAGE_CHARS.toLocaleString()} characters to send.`,
			);
		}
	};

	const handleSubmit = (message: PromptInputMessage): boolean | undefined => {
		/* PromptInput can dispatch a queued submit in the synchronous reset stack,
		 * before React supplies new access props. The registry advances this ref
		 * immediately; returning false keeps the draft in the box for the send
		 * the user will retry once the surface settles. */
		if (!ownsCurrentProjectScope() || disabled || overLimit || sourceBlocked)
			return false;
		const text = (message.text ?? "").trim();
		// Require typed text to send: a staged attachment alone never sends an
		// empty turn (the SA reads an attachment as context for a request, not as
		// the request itself). The disabled submit button covers the click path;
		// this guards every other submit route.
		if (!text) return false;
		// A normal send carries the staged refs directly; an answer send routes
		// through the sidebar, which buffers the refs and delivers them with the
		// round's answers (a question can ask for data, and the file IS part of
		// the answer). Either way the files leave the composer with this send.
		const attachments = visiblePicked.map(toAttachmentRef);
		pendingFiles.current = visiblePicked;
		onSend(
			{
				text,
				attachments: attachments.length > 0 ? attachments : undefined,
			},
			(retained) => {
				if (!ownsCurrentProjectScope() || !emptyDraft.current) return;
				textInput.setInput(message.text);
				// A retry may have removed files from the original request.
				setPicked(
					pendingFiles.current.filter((asset) =>
						retained.some((ref) => ref.assetId === asset.id),
					),
				);
				pendingFiles.current = [];
			},
		);
		// PromptInput clears the draft after we return; we clear the staged
		// attachments.
		setPicked([]);
	};

	return (
		<>
			<PromptInput
				className={cn(
					// Pad so the rounded input floats inside its container. The InputGroup
					// already carries the border + violet focus ring; without padding its
					// rounded corners + ring sit flush against the centered card's
					// rounded-2xl overflow-hidden edge and get cropped. So the form itself
					// needs no ring/fill: just padding, plus a top divider when docked.
					"p-3",
					centered ? "" : "border-t border-nova-border",
				)}
				onSubmit={handleSubmit}
			>
				<ChatAttachmentBar
					staged={staged}
					visible={visiblePicked}
					onRemove={removePicked}
					onExtracted={reconcileExtract}
					onRetry={(assetId) => {
						if (ownsCurrentProjectScope())
							setRetrying((cur) => new Set([...cur, assetId]));
					}}
					extractionAbortSignal={extractionAbortSignal}
					onPreview={(asset) => {
						if (!ownsCurrentProjectScope()) return;
						setPreviewTarget({
							id: asset.id,
							kind: asset.kind,
							filename: asset.displayName ?? asset.originalFilename,
							title: asset.extract?.title,
							summary: asset.extract?.summary,
						});
					}}
				/>
				{failedSource && (
					<p role="status" className="px-3 text-sm text-nova-text-secondary">
						{sourceNotice}
					</p>
				)}
				<PromptInputBody>
					<PromptInputTextarea
						disabled={disabled}
						onKeyDown={handleTextareaKeyDown}
						/* The opening prompt sits directly under a heading that
						 * already asks what you would like to build, so this names
						 * the box instead of asking the same question twice. */
						placeholder={
							openingPrompt
								? "Describe your app"
								: "What would you like to change?"
						}
					/>
				</PromptInputBody>
				<PromptInputFooter>
					<PromptInputTools>
						{/* Attach from the file manager. Disabled only while a turn is in
						 *  flight (staging something you can't yet send reads as broken).
						 *  While a question card waits the button stays live: a question
						 *  can ask for data, and the file rides the answer. */}
						<Tooltip>
							<TooltipTrigger
								render={
									<Button
										type="button"
										variant="ghost"
										size="icon"
										onClick={() => {
											if (ownsCurrentProjectScope()) setPickerOpen(true);
										}}
										disabled={disabled}
										aria-label="Attach a file"
										className="text-nova-text-muted"
									>
										<Icon icon={tablerPaperclip} className="size-4" />
									</Button>
								}
							/>
							<TooltipContent>Attach a file</TooltipContent>
						</Tooltip>
					</PromptInputTools>
					{/* Counter + cost chip + submit grouped on the right. The counter is
					 *  hidden until the text nears the limit; the cost chip is a calm,
					 *  informational hint of what this turn will spend (muted, not a
					 *  semantic warning: it informs, it doesn't alarm; the number is
					 *  `chargeAmount(appReady)`, so it tracks the real charge exactly).
					 *  The submit is disabled when the text is empty (a staged attachment
					 *  alone can't send) or over the limit (the text is never truncated:
					 *  only sending is blocked). While a turn is in flight the whole input
					 *  is disabled. The send arrow stays still because the one activity row
					 *  above the composer already narrates progress. */}
					<div className="flex items-center gap-2">
						<CharCounter length={textLength} max={MAX_CHAT_MESSAGE_CHARS} />
						<Tooltip>
							<TooltipTrigger render={<CreditAmount value={cost} />} />
							<TooltipContent>
								{appReady
									? `Edits use ${cost} credits. Clarifying questions are free.`
									: `This build will use ${cost} credits.`}
								{summary && (
									<span className="mt-0.5 block text-nova-text-muted">
										You have {summary.balance.toLocaleString()} credits left
										this month.
									</span>
								)}
							</TooltipContent>
						</Tooltip>
						{/* The send is the composer's primary action, so it wears the
						 *  lilac action keycap: the bright square is what makes the
						 *  arrow read as the button that sends, no text label needed. */}
						<Tooltip>
							<TooltipTrigger
								render={
									<PromptInputSubmit
										disabled={
											disabled || overLimit || !hasText || sourceBlocked
										}
										variant="default"
										aria-label="Send"
									/>
								}
							/>
							<TooltipContent>
								{sourceBlocked ? sourceNotice : "Send"}
							</TooltipContent>
						</Tooltip>
					</div>
				</PromptInputFooter>
			</PromptInput>

			{/* The file manager + the preview dialog live OUTSIDE the form (both
			 *  portal to the body anyway), so their internal buttons can't submit
			 *  the composer. The picker only offers chat-attachable kinds; the
			 *  preview opens from a staged chip. */}
			<MediaPickerDialog
				selectionAuthority="project"
				open={pickerOpen}
				onOpenChange={(open) => {
					if (!open || ownsCurrentProjectScope()) setPickerOpen(open);
				}}
				kinds={CHAT_ATTACHMENT_KINDS}
				unavailableReason={chatUnavailableReason}
				appId={appId}
				onPick={(selection) => {
					if (selection.kind === "uploaded") addPicked(selection.asset);
				}}
			/>
			<AssetPreviewDialog
				target={accessPhase === "authorized" ? previewTarget : null}
				onOpenChange={(open) => {
					if (!open) setPreviewTarget(null);
				}}
			/>
		</>
	);
}
