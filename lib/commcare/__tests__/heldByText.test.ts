/**
 * The process-wide answers held by their text.
 *
 * Contract: what is held weighs at most the budget, by the weight the cache
 * is given, and stays within any separate cap on source characters. The oldest answers go first; an answer heavier than the whole
 * budget is answered and never held, so it evicts nothing.
 */

import { describe, expect, it } from "vitest";
import { HeldByText } from "../heldByText";
import { createHeldXmlParser } from "../xmlParse";

describe("answers held by their text", () => {
	it("evicts the oldest answers once their weight passes the budget", () => {
		let asked = 0;
		const held = new HeldByText<number>(10, (answer) => answer);
		const answer = (weight: number) => () => {
			asked += 1;
			return weight;
		};
		held.of("a", answer(4));
		held.of("b", answer(4));
		held.of("c", answer(4));
		expect(asked).toBe(3);
		/* "a" went to make room for "c"; "b" and "c" are held. */
		held.of("b", answer(4));
		held.of("c", answer(4));
		expect(asked).toBe(3);
		held.of("a", answer(4));
		expect(asked).toBe(4);
	});

	it("answers an answer heavier than the budget and holds it not, evicting nothing", () => {
		let asked = 0;
		const held = new HeldByText<number>(10, (answer) => answer);
		const answer = (weight: number) => () => {
			asked += 1;
			return weight;
		};
		held.of("small", answer(3));
		expect(held.of("huge", answer(11))).toBe(11);
		held.of("huge", answer(11));
		held.of("small", answer(3));
		expect(asked).toBe(3);
	});

	it("weighs an answer by its text's length where it is given no weight", () => {
		let asked = 0;
		const held = new HeldByText<string>(5);
		const answer = () => {
			asked += 1;
			return "x";
		};
		held.of("abc", answer);
		held.of("de", answer);
		held.of("abc", answer);
		expect(asked).toBe(2);
		held.of("f", answer);
		held.of("abc", answer);
		expect(asked).toBe(4);
	});
});

describe("XML source and tree limits", () => {
	it.each(["<f>one</f>", "<f>broken"])(
		"counts a held parse of %s against the same text budget as other results",
		(first) => {
			const other = "<g/>";
			const parse = createHeldXmlParser(100, first.length + other.length);
			const original = parse(first);
			expect("doc" in original).toBe(first.endsWith("</f>"));
			const second = parse(other);
			expect(parse(first)).toBe(original);
			// A small malformed text evicts the oldest answer, not the last one read.
			parse("<");
			expect(parse(other)).toBe(second);
			expect(parse(first)).not.toBe(original);
		},
	);
	it("does not evict a small form to answer an oversized success or failure", () => {
		const parse = createHeldXmlParser(100, 8);
		const kept = parse("<f/>");
		for (const source of ["<g>long</g>", "<g>broken"]) {
			expect(parse(source)).not.toBe(parse(source));
			expect(parse("<f/>")).toBe(kept);
		}
	});
	it("still evicts dense trees when there is room for their source text", () => {
		const parse = createHeldXmlParser(3, 1000);
		const text = "<a><b/></a>";
		const first = parse(text);
		expect(parse(text)).toBe(first);
		parse("<c><d/></c>");
		expect(parse(text)).not.toBe(first);
	});
});
