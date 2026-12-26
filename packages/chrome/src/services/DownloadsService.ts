import {
	createState,
	createDelegate,
	type Delegate,
	type Stateful,
} from "dreamland/core";
import type { RawDownload } from "../proxy/scramjet";
import {
	animateDownloadFly,
	showDownloadsPopup,
} from "../components/Omnibar/Omnibar";
import { settingsService } from "..";
import { Service } from "./Service";

export type DownloadEntry = {
	url: string;
	filename: string;
	timestamp: number;
	size: number;
	id: string;
	cancelled: boolean;

	progress?: number;
	progressbytes?: number;
	paused?: boolean;
	cancel?: Delegate<void>;
	pause?: Delegate<void>;
};

export type SerializedDownloadEntry = Pick<
	DownloadEntry,
	"url" | "filename" | "timestamp" | "size" | "id" | "cancelled"
>;

export type DownloadsServiceState = {
	downloads: SerializedDownloadEntry[];
};

const serializeEntry = (entry: DownloadEntry): SerializedDownloadEntry => ({
	// a data: URL holds the whole file, which is not history's to keep
	url: entry.url.startsWith("data:") ? "data:," : entry.url,
	filename: entry.filename,
	timestamp: entry.timestamp,
	size: entry.size,
	id: entry.id,
	// one still running cannot be resumed by whoever loads this
	cancelled: entry.cancelled || entry.progress !== undefined,
});

const isClearable = (entry: DownloadEntry, since: number) =>
	entry.timestamp >= since && entry.progress === undefined;

export class DownloadsService extends Service {
	/** Downloads started since the browser opened. */
	sessionDownloadHistory: Stateful<DownloadEntry>[] = [];
	/** Those and the ones saved from earlier sessions, newest first. */
	globalDownloadHistory: Stateful<DownloadEntry>[] = [];
	current: Stateful<DownloadEntry> | null = null;

	constructor(data: DownloadsServiceState | null) {
		super();
		if (data && !settingsService.settings.clearHistoryOnExit)
			this.globalDownloadHistory = data.downloads.map((entry) =>
				createState<DownloadEntry>({ ...entry })
			);
		use(this.globalDownloadHistory)
			.constrain(this)
			.listen(() => this.markDirty());
		use(settingsService.settings.clearHistoryOnExit)
			.constrain(this)
			.listen(() => this.markDirty());
	}

	save(): DownloadsServiceState {
		return {
			downloads: settingsService.settings.clearHistoryOnExit
				? []
				: this.globalDownloadHistory.map(serializeEntry),
		};
	}

	async startDownload(download: RawDownload): Promise<Stateful<DownloadEntry>> {
		let downloaded = 0;
		animateDownloadFly();

		let filename = download.filename;
		if (!filename) {
			let url = new URL(download.url);
			filename =
				decodeURIComponent(url.pathname.split("/").at(-1) || "") ||
				url.hostname.replaceAll(".", "-");
		}

		let cancel = createDelegate<void>();
		let pause = createDelegate<void>();

		let entry: Stateful<DownloadEntry> = createState({
			filename,
			url: download.url,
			size: download.length,
			timestamp: Date.now(),
			id: crypto.randomUUID(),
			cancelled: false,

			progress: 0,
			progressbytes: 0,
			paused: false,
			cancel,
			pause,
		});
		this.current = entry;
		this.globalDownloadHistory = [entry, ...this.globalDownloadHistory];
		this.sessionDownloadHistory = [entry, ...this.sessionDownloadHistory];

		let resumeResolver: (() => void) | null = null;
		const ac = new AbortController();

		pause.listen(() => {
			entry.paused = !entry.paused;
			if (!entry.paused) {
				resumeResolver?.();
				resumeResolver = null;
			}
		});

		cancel.listen(() => {
			entry.cancelled = true;
			ac.abort();
		});

		const pausableProgress = new TransformStream<Uint8Array, Uint8Array>({
			async transform(chunk, controller) {
				if (entry.paused)
					await new Promise<void>((res) => (resumeResolver = res));
				downloaded += chunk.byteLength;
				entry.progressbytes = downloaded;
				const progress = Math.min(
					(download.length ? downloaded / download.length : 0) + 0.1,
					1
				);
				entry.progress = progress;
				controller.enqueue(chunk);
			},
		});

		const streamnull = new WritableStream<Uint8Array>({
			write() {},
		});

		try {
			// body may be any BodyInit, not necessarily a stream
			await new Response(download.body)
				.body!.pipeThrough(pausableProgress)
				.pipeTo(streamnull, { signal: ac.signal });
		} catch (err) {
			if ((err as any)?.name !== "AbortError") throw err;
		}
		entry.cancel = undefined;
		entry.pause = undefined;
		entry.progress = undefined;
		entry.progressbytes = undefined;
		entry.paused = false;
		// it is saved as cancelled until it finishes
		this.markDirty();
		showDownloadsPopup();
		setTimeout(() => {
			this.current = null;
		}, 1000);

		return entry;
	}

	/** How many downloads `clearHistory` would forget. */
	countHistory(since = 0): number {
		return this.globalDownloadHistory.filter((e) => isClearable(e, since))
			.length;
	}

	/**
	 * Forget downloads started at or after `since`, or all of them. Ones still
	 * running stay listed, so they can be paused or cancelled.
	 */
	clearHistory(since = 0): void {
		const keep = (entry: DownloadEntry) => !isClearable(entry, since);
		this.globalDownloadHistory = this.globalDownloadHistory.filter(keep);
		this.sessionDownloadHistory = this.sessionDownloadHistory.filter(keep);
	}

	pauseDownload(): void {
		if (this.current) {
			this.current.pause!();
		}
	}

	cancelDownload(): void {
		if (this.current) {
			this.current.cancel!();
		}
	}
}
