import * as Sentry from "@sentry/nextjs";
import { browserReplayPrivacy } from "../../sentry.dataCollection";

// Use a fresh client and an in-memory transport. The real recorder writes
// uncompressed segments so the test can inspect both snapshots and edits.
const recordings: string[] = [];
const initial = document.createElement("section");
initial.className = "initial-view";
initial.dataset.detailCaseId = "private-initial";
const link = document.createElement("a");
link.href = "/preview?case=private-destination";
initial.append(link);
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
	integrations: [replay],
	replaysSessionSampleRate: 1,
	transport: () => ({
		send(envelope) {
			for (const [header, payload] of envelope[1]) {
				if (header.type === "replay_recording" && typeof payload === "string")
					recordings.push(payload);
			}
			return Promise.resolve({ statusCode: 200 });
		},
		flush: () => Promise.resolve(true),
	}),
} satisfies Sentry.BrowserOptions);

const api = {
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
