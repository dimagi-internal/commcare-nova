/**
 * Wrapper that makes a text surface (LabelContent) click-activatable in
 * edit mode.
 *
 * In edit mode: wraps children with a subtle hover background tint and
 * pointer cursor. On click, swaps the static children for an
 * InlineTextEditor. On save, swaps back to static rendering. The text
 * cursor appears naturally when the TipTap editor opens.
 *
 * In preview mode: renders children as-is (zero overhead).
 *
 * The `data-text-editable` attribute enables Tab navigation discovery:
 * InlineTextEditor's Tab handler queries all [data-text-editable] elements
 * in DOM order to find the next/previous field.
 */

"use client";
import dynamic from "next/dynamic";
import {
	type ReactNode,
	useCallback,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { RejectionInline } from "@/components/builder/RejectionNotice";
import type { CommitOutcome, ProseTemplate } from "@/lib/domain";
import type { ProseSlotRef } from "@/lib/domain/expression/types";
import { useCanEdit, usePreviewing } from "@/lib/session/hooks";
import { onNewFocusIntent } from "@/lib/ui/hooks/useDeferredFocus";

import type { FieldType } from "./fieldStyles";
import type { FormatTextControl } from "./useLabelFormatText";

const loadInlineTextEditor = () => import("./InlineTextEditor");
const InlineTextEditor = dynamic(
	() => loadInlineTextEditor().then((module) => module.InlineTextEditor),
	{
		loading: () => (
			<div className="min-h-10 py-2 text-xs text-nova-text-muted" role="status">
				Opening text editor
			</div>
		),
	},
);

interface TextEditableProps {
	/** Canonical Markdown-plus-reference template for this field. */
	value: ProseTemplate;
	/** Called when the editor saves a new value. Undefined = read-only (no text mode editing). */
	onSave: ((value: ProseTemplate) => CommitOutcome | undefined) | undefined;
	/** Which text surface: drives InlineTextEditor styling. */
	fieldType: FieldType;
	/** Static rendering of this field (LabelContent). Shown when not editing. */
	children: ReactNode;
	/** A label's Format text toggle, shown in the editor's toolbar. */
	formatText?: FormatTextControl;
	/** The text's prose slot, where a calculated value is parsed, checked and
	 *  printed. */
	proseSlot?: ProseSlotRef;
}

export function TextEditable({
	value,
	onSave,
	fieldType,
	children,
	formatText,
	proseSlot,
}: TextEditableProps) {
	const previewing = usePreviewing();
	const canEdit = useCanEdit();
	const [editing, setEditing] = useState(false);
	const [rejection, setRejection] = useState<string>();
	/** Viewport coordinates of the activation click: passed to the editor
	 *  so it can place the cursor at the correct text position via posAtCoords. */
	const clickPosRef = useRef<{ x: number; y: number } | null>(null);

	const handleSave = useCallback(
		(newValue: ProseTemplate): CommitOutcome | undefined => {
			if (JSON.stringify(newValue) === JSON.stringify(value)) {
				clickPosRef.current = null;
				setRejection(undefined);
				setEditing(false);
				return undefined;
			}
			const outcome = onSave?.(newValue);
			if (outcome !== undefined && !outcome.ok) {
				setRejection(
					outcome.messages[0] ?? "This change did not pass the app guardrails.",
				);
				return outcome;
			}
			clickPosRef.current = null;
			setRejection(undefined);
			setEditing(false);
			return outcome;
		},
		[value, onSave],
	);

	/** Cancel editing: revert to the static view without persisting changes. */
	const handleCancel = useCallback(() => {
		clickPosRef.current = null;
		setRejection(undefined);
		setEditing(false);
	}, []);

	// Until the lazy editor mounts it cannot see a blur. Cancel a pending
	// activation if the author has already moved to another control.
	const pending = useRef<(() => void) | undefined>(undefined);
	const stopWatching = useCallback(() => {
		pending.current?.();
		pending.current = undefined;
	}, []);
	useLayoutEffect(() => stopWatching, [stopWatching]);
	const open = useCallback(
		(point: { x: number; y: number } | null) => {
			stopWatching();
			pending.current = onNewFocusIntent(() => {
				stopWatching();
				handleCancel();
			});
			clickPosRef.current = point;
			setRejection(undefined);
			setEditing(true);
		},
		[stopWatching, handleCancel],
	);

	/** Keyboard activation: Enter or Space activates the inline editor
	 *  without a click position (cursor lands at end of text). */
	const handleKeyDown = useCallback(
		(e: React.KeyboardEvent) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				e.stopPropagation();
				open(null);
			}
		},
		[open],
	);

	/* Previewing, no save handler, or a view-only Project member, render
	 * children as-is (static, non-editable). Still wrap in a div with matching
	 * padding so content doesn't shift when toggling preview (flipbook parity). */
	if (previewing || !onSave || !canEdit) {
		return <div className="px-[5px] py-[5px]">{children}</div>;
	}

	/* Active editing: swap in the WYSIWYG editor. */
	if (editing) {
		return (
			<div
				className="rounded-lg px-[5px] py-[5px] cursor-text"
				data-text-editable
				data-no-drag
			>
				<InlineTextEditor
					value={value}
					onSave={handleSave}
					onCancel={handleCancel}
					fieldType={fieldType}
					autoFocus
					onReady={stopWatching}
					clickPosition={clickPosRef.current}
					formatText={formatText}
					proseSlot={proseSlot}
				/>
				<RejectionInline message={rejection ?? null} className="max-w-sm" />
			</div>
		);
	}

	/* Edit mode idle: semantic <button> with background tint + pointer
	 * cursor on hover. Cursor becomes text naturally when TipTap activates. */
	return (
		<button
			type="button"
			data-text-editable
			onPointerEnter={() => void loadInlineTextEditor()}
			onFocus={() => void loadInlineTextEditor()}
			onClick={(event) => {
				event.stopPropagation();
				open({ x: event.clientX, y: event.clientY });
			}}
			onKeyDown={handleKeyDown}
			className="nova-focusable w-full text-left bg-transparent border-none p-0 font-[inherit] rounded-lg px-[5px] py-[5px] transition-colors hover:bg-nova-violet/[0.06] cursor-pointer"
		>
			{children}
		</button>
	);
}
