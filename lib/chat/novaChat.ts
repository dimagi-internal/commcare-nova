"use client";

import { Chat } from "@ai-sdk/react";
import type { ChatInit, UIMessage } from "ai";
import type { NovaChatTransport } from "./novaChatTransport";

/**
 * A cold Chat.resumeStream() creates a fresh assistant response. Its first
 * write replaces the entire message by id, including parts from older streams
 * that this stream cannot replay. Keep those saved parts alongside the suffix
 * in the React snapshots. The SDK still owns the parser, tools and transport.
 */
export class NovaChat<M extends UIMessage> extends Chat<M> {
	constructor(init: ChatInit<M> & { transport: NovaChatTransport<M> }) {
		// Only the live SDK response receives a prefix. A tool answer updates
		// the published snapshot (which already has it), as does a later POST.
		const prefixes = new WeakMap<M, M>();
		const snapshot = (response: M): M => {
			const seed = prefixes.get(response);
			if (!seed) return response;
			return {
				...response,
				metadata:
					seed.metadata &&
					typeof seed.metadata === "object" &&
					typeof response.metadata === "object"
						? { ...seed.metadata, ...response.metadata }
						: (response.metadata ?? seed.metadata),
				parts: [...seed.parts, ...response.parts],
			};
		};
		super({
			...init,
			onFinish(event) {
				const message = snapshot(event.message);
				prefixes.delete(event.message);
				init.onFinish?.({ ...event, message });
			},
		});

		// Decorate this Chat's own ChatState write. Leave its notifications,
		// React snapshots and all other Chat instances alone.
		const replace = this.state.replaceMessage.bind(this.state);
		this.state.replaceMessage = (index, response) => {
			if (response.parts.length === 0) {
				const seed = init.transport.takeReplaySeed(response.id);
				if (seed) prefixes.set(response, seed);
			}
			replace(index, snapshot(response));
		};
	}
}
