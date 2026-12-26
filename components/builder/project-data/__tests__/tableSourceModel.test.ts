/**
 * The two table-source confirmations' state: what each shows follows from
 * the answers it took for what the person chose, whatever order the
 * server's answers arrive in.
 */
import { describe, expect, it } from "vitest";
import {
	appsStillListed,
	canCreateSeparateTable,
	draftAfterReview,
	requestSeparateReview,
	SEPARATE_TABLE_UNREAD,
	separateReviewRead,
	separateTableRefused,
	TAKE_HQ_TABLE_UNCHOSEN,
	type TableSourceReview,
	type TakeHqTableEvent,
	type TakeHqTableState,
	takeHqTablePending,
	takeHqTableReducer,
	takeHqTableWorking,
} from "../tableSourceModel";

const CHOOSE =
	"You can choose the project space whose table Nova uses for this one.";
const reviewOf = (domain: string): TableSourceReview => ({
	title: `Use the table in ${domain} for Districts?`,
	lines: [`${domain} holds 3 rows.`],
	reviewDigest: `digest-${domain}`,
});
const run = (...events: TakeHqTableEvent[]): TakeHqTableState =>
	events.reduce(takeHqTableReducer, TAKE_HQ_TABLE_UNCHOSEN);

describe("Use the table from CommCare HQ", () => {
	it("invites a choice, and reads no table, until a project space is chosen", () => {
		expect(takeHqTableWorking(TAKE_HQ_TABLE_UNCHOSEN)).toBe(false);
		expect(takeHqTablePending(TAKE_HQ_TABLE_UNCHOSEN, CHOOSE)).toBe(CHOOSE);
	});

	it("says it is reading only while the chosen project space's read is in flight", () => {
		const reading = run({ kind: "choose", key: "north" });
		expect(takeHqTableWorking(reading)).toBe(true);
		expect(takeHqTablePending(reading, CHOOSE)).toBe("Reading the table");
		const read = takeHqTableReducer(reading, {
			kind: "read",
			key: "north",
			review: reviewOf("north"),
			refusal: null,
		});
		expect(takeHqTableWorking(read)).toBe(false);
		expect(read.review).toEqual(reviewOf("north"));
	});

	it("keeps the review of the project space now chosen where an earlier choice's answer lands after it", () => {
		const state = run(
			{ kind: "choose", key: "north" },
			{ kind: "choose", key: "south" },
			{ kind: "read", key: "south", review: reviewOf("south"), refusal: null },
			{ kind: "read", key: "north", review: reviewOf("north"), refusal: null },
		);
		expect(state).toMatchObject({ chosen: "south", review: reviewOf("south") });
		expect(takeHqTableWorking(state)).toBe(false);
	});

	it("stays reading the project space now chosen where an earlier choice's answer lands first", () => {
		const state = run(
			{ kind: "choose", key: "north" },
			{ kind: "choose", key: "south" },
			{ kind: "read", key: "north", review: null, refusal: "North refused." },
		);
		expect(state).toMatchObject({
			chosen: "south",
			review: null,
			refusal: null,
		});
		expect(takeHqTableWorking(state)).toBe(true);
	});

	it("shows a refusal of the confirmation with the review read again", () => {
		const state = run(
			{ kind: "choose", key: "north" },
			{ kind: "read", key: "north", review: reviewOf("north"), refusal: null },
			{ kind: "confirm" },
			{ kind: "choose", key: "north" },
			{
				kind: "read",
				key: "north",
				refusal: "Something changed.",
				review: { ...reviewOf("north"), reviewDigest: "moved" },
			},
		);
		expect(state).toMatchObject({
			confirming: false,
			refusal: "Something changed.",
			review: { reviewDigest: "moved" },
		});
	});

	it("drops the prior HQ table decision when its fresh review is refused", () => {
		const state = run(
			{ kind: "choose", key: "north" },
			{ kind: "read", key: "north", review: reviewOf("north"), refusal: null },
			{ kind: "confirm" },
			{ kind: "choose", key: "north" },
			{
				kind: "read",
				key: "north",
				review: null,
				refusal: "Table unavailable.",
			},
		);
		expect(state).toMatchObject({
			review: null,
			refusal: "Table unavailable.",
		});
		expect(takeHqTableWorking(state)).toBe(false);
	});
});

describe("Create a separate table", () => {
	const review = {
		title: "Create a separate table",
		lines: [],
		reviewDigest: "first",
		apps: [{ appId: "a", appName: "Visits", deleted: false }],
		suggested: { name: "Locations 2", tag: "locations_2" },
		sourceWorkbookRequired: true,
		sourceReviewToken: "workbook-1",
	};
	const chosen = {
		...separateReviewRead(SEPARATE_TABLE_UNREAD, { ok: true, review }),
		name: "Clinic locations",
		apps: ["a"],
		workbook: new File(["visits"], "locations.xlsx"),
		workbookConfirmed: true,
	};

	it.each(["review-moved", "app-changed"] as const)(
		"retires the old approval on %s even if the only reader is gone",
		(reason) => {
			expect(canCreateSeparateTable(chosen)).toBe(true);
			const reading = separateTableRefused(chosen, {
				ok: false,
				reason,
				message: "Changed.",
			});
			expect(canCreateSeparateTable(reading)).toBe(false);
			expect(reading.workbook).toBeNull();
			const refused = separateReviewRead(reading, {
				ok: false,
				message: "No active reader.",
			});
			expect(refused).toMatchObject({
				refusal: "No active reader.",
				apps: [],
				review: null,
				workbook: null,
				workbookConfirmed: false,
			});
			expect(canCreateSeparateTable(refused)).toBe(false);
			const later = separateReviewRead(requestSeparateReview(refused, {}), {
				ok: true,
				review,
			});
			expect(later.apps).toEqual([]);
			expect(canCreateSeparateTable(later)).toBe(false);
		},
	);

	it("keeps only surviving choices and the typed name on a new review, requiring a fresh workbook", () => {
		const reading = separateTableRefused(
			{ ...chosen, apps: ["a", "b"] },
			{ ok: false, reason: "app-changed", message: "Changed." },
		);
		const fresh = separateReviewRead(reading, {
			ok: true,
			review: {
				...review,
				sourceReviewToken: "workbook-2",
				reviewDigest: "second",
				suggested: { name: "Locations 3", tag: "locations_3" },
			},
		});
		expect(fresh).toMatchObject({
			refusal: "Changed.",
			review: { reviewDigest: "second" },
			apps: ["a"],
			name: "Clinic locations",
			tag: "locations_3",
			workbook: null,
			workbookConfirmed: false,
		});
		expect(canCreateSeparateTable(fresh)).toBe(false);
	});

	it("drops an app the review read again no longer lists, keeping the rest in order", () => {
		expect(
			appsStillListed(["b", "a", "c"], [{ appId: "a" }, { appId: "c" }]),
		).toEqual(["a", "c"]);
	});
});

describe("draftAfterReview", () => {
	it("takes the first suggestion", () => {
		expect(draftAfterReview("", undefined, "Villages copy")).toBe(
			"Villages copy",
		);
	});

	it("keeps what the person typed when the review is read again", () => {
		expect(
			draftAfterReview("Clinic villages", "Villages copy", "Villages copy"),
		).toBe("Clinic villages");
		expect(draftAfterReview("", "Villages copy", "Villages copy")).toBe("");
	});

	it("follows a new suggestion while the text is still the last one shown", () => {
		expect(
			draftAfterReview("Villages copy", "Villages copy", "Villages 2"),
		).toBe("Villages 2");
	});
});
