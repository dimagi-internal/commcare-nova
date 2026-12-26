/**
 * The state of the two table-source confirmations (`TableSourceActions.tsx`)
 * as pure transitions, so what each dialog shows follows from the answers it
 * took and never from the order the server's answers came back in.
 */

import type { ManagedTableOutcome } from "@/lib/deployment/managedData";
import type {
	SeparateTableOutcome,
	SeparateTableReview,
} from "@/lib/deployment/separateTable";

/** A confirmation's reading of the change, as the server answers it. */
export interface TableSourceReview {
	readonly title: string;
	readonly lines: readonly string[];
	readonly reviewDigest: string;
}

/** Each operation owns a fresh object, even on a return to the same space. */
export interface TakeHqTableRequest {
	readonly key: string;
}

export interface TakeHqTableState {
	readonly chosen: string | null;
	readonly reading: TakeHqTableRequest | null;
	readonly confirming: TakeHqTableRequest | null;
	readonly review: TableSourceReview | null;
	readonly refusal: string | null;
}

export const TAKE_HQ_TABLE_UNCHOSEN: TakeHqTableState = {
	chosen: null,
	reading: null,
	confirming: null,
	review: null,
	refusal: null,
};

export type TakeHqTableEvent =
	/** The person chose a project space, and its table is read. */
	| {
			readonly kind: "choose";
			readonly request: TakeHqTableRequest;
			/** An automatic re-read belongs to the confirmation that requested it. */
			readonly afterConfirmation?: TakeHqTableRequest;
	  }
	| {
			readonly kind: "read";
			readonly request: TakeHqTableRequest;
			readonly review: TableSourceReview | null;
			readonly refusal: string | null;
	  }
	| { readonly kind: "confirm"; readonly request: TakeHqTableRequest }
	| {
			readonly kind: "confirmed";
			readonly request: TakeHqTableRequest;
			readonly refusal: string;
			readonly reason?: Extract<ManagedTableOutcome, { ok: false }>["reason"];
	  };

export function takeHqTableReducer(
	state: TakeHqTableState,
	event: TakeHqTableEvent,
): TakeHqTableState {
	switch (event.kind) {
		case "choose":
			if (
				event.afterConfirmation &&
				event.afterConfirmation !== state.confirming
			)
				return state;
			return {
				chosen: event.request.key,
				reading: event.request,
				confirming: null,
				review: null,
				refusal: null,
			};
		case "read":
			if (event.request !== state.reading) return state;
			return {
				...state,
				reading: null,
				review: event.review,
				refusal: event.refusal,
			};
		case "confirm":
			if (
				event.request.key !== state.chosen ||
				!state.review ||
				state.confirming
			)
				return state;
			return { ...state, confirming: event.request, refusal: null };
		case "confirmed":
			if (event.request !== state.confirming) return state;
			return {
				...state,
				confirming: null,
				refusal: event.refusal,
				// Lost authority or a changed source invalidates the prior
				// decision. A transient outage still permits a retry.
				review:
					event.reason &&
					[
						"not-found",
						"not-permitted",
						"not-connected",
						"cannot-read",
						"state-changed",
						"table-gone",
					].includes(event.reason)
						? null
						: state.review,
			};
	}
}

/** Whether the dialog is waiting on the server. */
export function takeHqTableWorking(state: TakeHqTableState): boolean {
	return state.reading !== null || state.confirming !== null;
}

/** What the dialog says under its title before a review is on screen. */
export function takeHqTablePending(
	state: TakeHqTableState,
	choose: string,
): string {
	if (state.chosen === null) return choose;
	if (state.reading !== null) return "Reading the table";
	return "";
}

/**
 * The apps a separate table's confirmation still has chosen once its review
 * is read again: only those the new review lists, since an app that stopped
 * reading the table has no box left to clear, and the server refuses a choice
 * that names it.
 */
export function appsStillListed(
	chosen: readonly string[],
	listed: readonly { readonly appId: string }[],
): readonly string[] {
	const ids = new Set(listed.map((app) => app.appId));
	return chosen.filter((id) => ids.has(id));
}

/**
 * A separate table's name or export name once its review is read again (as
 * ticking "Keep saved worker assignments" does): the new suggestion while the
 * text is still the suggestion last shown, and the person's own text once
 * they changed it, so a re-read never throws away what they typed.
 */
export function draftAfterReview(
	current: string,
	shownSuggestion: string | undefined,
	nextSuggestion: string,
): string {
	return shownSuggestion === undefined || current === shownSuggestion
		? nextSuggestion
		: current;
}

/** A new request retires the old review and its workbook together. Keep
 * draft names and pending app choices only to reconcile against a fresh
 * review. A failed read leaves no selection that a later read can revive. */
export interface SeparateTableState {
	readonly request: {
		readonly preserveGlobalAssignments?: true;
		readonly notice?: string;
	};
	readonly review: SeparateTableReview | null;
	readonly refusal: string | null;
	readonly apps: readonly string[];
	readonly workbook: File | null;
	readonly workbookConfirmed: boolean;
	readonly name: string;
	readonly tag: string;
	readonly suggested?: SeparateTableReview["suggested"];
}

export const SEPARATE_TABLE_UNREAD: SeparateTableState = {
	request: {},
	review: null,
	refusal: null,
	apps: [],
	workbook: null,
	workbookConfirmed: false,
	name: "",
	tag: "",
};

export function canCreateSeparateTable(state: SeparateTableState): boolean {
	return (
		state.review !== null &&
		state.apps.length > 0 &&
		state.name.trim() !== "" &&
		state.tag.trim() !== "" &&
		(!state.review.sourceWorkbookRequired ||
			(state.workbook !== null && state.workbookConfirmed))
	);
}

export function requestSeparateReview(
	state: SeparateTableState,
	request: SeparateTableState["request"],
): SeparateTableState {
	return {
		...state,
		request,
		review: null,
		workbook: null,
		workbookConfirmed: false,
		refusal: null,
	};
}

export function separateReviewRead(
	state: SeparateTableState,
	answer:
		| { ok: true; review: SeparateTableReview }
		| { ok: false; message: string },
): SeparateTableState {
	if (!answer.ok)
		return {
			...state,
			refusal: answer.message,
			review: null,
			apps: [],
			workbook: null,
			workbookConfirmed: false,
		};
	const { review } = answer;
	return {
		...state,
		refusal: state.request.notice ?? null,
		review,
		apps: appsStillListed(state.apps, review.apps),
		name: draftAfterReview(
			state.name,
			state.suggested?.name,
			review.suggested.name,
		),
		tag: draftAfterReview(
			state.tag,
			state.suggested?.tag,
			review.suggested.tag,
		),
		suggested: review.suggested,
	};
}

export function separateTableRefused(
	state: SeparateTableState,
	answer: Extract<SeparateTableOutcome, { ok: false }>,
): SeparateTableState {
	switch (answer.reason) {
		case "review-moved":
		case "app-changed":
			return requestSeparateReview(state, {
				...state.request,
				notice: answer.message,
			});
		case "not-found":
		case "not-permitted":
			return separateReviewRead(state, answer);
		default:
			return { ...state, refusal: answer.message };
	}
}
