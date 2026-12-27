import * as Sentry from "@sentry/nextjs";
import {
	browserReplayPrivacy,
	caseReplayGuard,
} from "../../sentry.dataCollection";

// Use a fresh client and an in-memory transport. The real recorder writes
// uncompressed segments so the test can inspect both snapshots and edits.
const recordings: string[] = [];
const guard = caseReplayGuard();
const buffer = window.location.search === "?buffer";
const initial = document.createElement("section");
initial.className = "initial-view";
initial.dataset.detailCaseId = "private-initial";
initial.setAttribute("aria-labelledby", "private-case-type");
const link = document.createElement("a");
link.href = "/preview?case=private-destination";
const label = document.createElement("label");
label.htmlFor = "private-choice";
const choice = document.createElement("input");
choice.type = "checkbox";
choice.id = label.htmlFor;
choice.setAttribute("aria-describedby", "private-description");
label.append(choice);
const select = document.createElement("select");
select.append(new Option("private-caption", "private-option"));
initial.append(link, label, select);
document.body.append(initial);
const replay = Sentry.replayIntegration({
	...browserReplayPrivacy,
	minReplayDuration: 0,
	stickySession: false,
	useCompression: false,
});
Sentry.init({
	dsn: "https://local@localhost/1",
	defaultIntegrations: false,
	integrations: [
		Sentry.breadcrumbsIntegration({ dom: false }),
		Sentry.httpContextIntegration(),
		guard,
		replay,
	],
	beforeBreadcrumb: guard.beforeBreadcrumb,
	replaysSessionSampleRate: buffer ? 0 : 1,
	replaysOnErrorSampleRate: buffer ? 1 : 0,
	transport: () => ({
		send(envelope) {
			for (const [header, payload] of envelope[1]) {
				if (header.type === "replay_event")
					recordings.push(JSON.stringify(payload));
				if (header.type === "replay_recording" && typeof payload === "string")
					recordings.push(payload);
			}
			return Promise.resolve({ statusCode: 200 });
		},
		flush: () => Promise.resolve(true),
	}),
} satisfies Sentry.BrowserOptions);

const api = {
	resetBuffer: async () => {
		if (replay.getRecordingMode() !== "buffer")
			throw new Error("Expected an error buffer");
		await replay.stop({ flush: false });
		replay.start();
		if (replay.getRecordingMode() !== "session")
			throw new Error("Expected a fresh recording");
	},
	read: async () => {
		await replay.stop();
		return recordings.join("\n");
	},
	close: async () => {
		await replay.stop({ flush: false });
		await Sentry.close();
	},
};
declare global {
	interface Window {
		sentryReplay: typeof api;
	}
}
window.sentryReplay = api;
