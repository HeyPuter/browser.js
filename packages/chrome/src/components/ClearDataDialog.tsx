import { css, type FC } from "dreamland/core";
import { clearScriptRewrites } from "@mercuryworkshop/scramjet/bundled-wasm";
import { Button } from "@components/Button";
import { Checkbox } from "@components/Checkbox";
import { downloadsService, faviconService, profileService } from "..";
import { controllers, httpCache } from "../proxy/Controller";

const HOUR = 60 * 60 * 1000;

/** Each range's start, in ms since the epoch; 0 is everything. */
const TIME_RANGES = {
	hour: { name: "Last hour", since: () => Date.now() - HOUR },
	"two-hours": { name: "Last two hours", since: () => Date.now() - 2 * HOUR },
	"four-hours": { name: "Last four hours", since: () => Date.now() - 4 * HOUR },
	today: { name: "Today", since: () => new Date().setHours(0, 0, 0, 0) },
	everything: { name: "Everything", since: () => 0 },
};

const plural = (count: number, noun: string) =>
	`${count.toLocaleString()} ${noun}${count === 1 ? "" : "s"}`;

async function clearCachedFiles(since: number) {
	faviconService.clearCache(since);
	await Promise.all([
		since > 0 ? httpCache.clearSince(since) : httpCache.bust(),
		// These carry no timestamps, and are only ever rebuilt from the scripts
		// themselves, so any range drops them all.
		clearScriptRewrites(controllers.map((c) => c.fetchHandler)),
	]);
}

/** Modelled on Firefox's "Clear browsing data and cookies". Opens on creation. */
export function ClearDataDialog(
	this: FC<
		{},
		{
			range: keyof typeof TIME_RANGES;
			history: boolean;
			downloads: boolean;
			cookies: boolean;
			cache: boolean;
			// when each HTTP cache entry was stored, once that has been read
			cachedAt: number[] | null;
			countFailed: boolean;
			clearing: boolean;
			failed: boolean;
		}
	>
) {
	this.range = "hour" as keyof typeof TIME_RANGES;
	this.history = true;
	this.downloads = true;
	this.cookies = true;
	this.cache = true;
	this.cachedAt = null as number[] | null;
	this.countFailed = false;
	this.clearing = false;
	this.failed = false;

	this.cx.mount = () => {
		const dialog = this.root as HTMLDialogElement;
		document.body.appendChild(dialog);
		dialog.showModal();
		httpCache.storedTimes().then(
			(times) => (this.cachedAt = times),
			(err) => {
				console.error("Failed to count cached files:", err);
				this.countFailed = true;
			}
		);
	};

	// What clearing the selected range would delete, as text
	const count = (noun: string, counter: (since: number) => number) =>
		use(this.range).map((range) =>
			plural(counter(TIME_RANGES[range].since()), noun)
		);
	const cachedFiles = use(this.range, this.cachedAt, this.countFailed).map(
		([range, cachedAt, countFailed]) => {
			if (countFailed) return "Could not be counted";
			if (!cachedAt) return "Counting…";
			const since = TIME_RANGES[range].since();
			return plural(
				cachedAt.filter((time) => time >= since).length +
					faviconService.countCache(since),
				"file"
			);
		}
	);

	const close = () => (this.root as HTMLDialogElement).close();

	const clear = async () => {
		const since = TIME_RANGES[this.range].since();
		this.clearing = true;
		this.failed = false;
		try {
			if (this.history) profileService.clearHistory(since);
			if (this.downloads) downloadsService.clearHistory(since);
			if (this.cookies) profileService.clearCookies(since);
			if (this.cache) await clearCachedFiles(since);
			close();
		} catch (err) {
			console.error("Failed to clear browsing data:", err);
			this.failed = true;
		} finally {
			this.clearing = false;
		}
	};

	return (
		<dialog
			aria-labelledby="clear-data-title"
			on:close={() => this.root.remove()}
		>
			<h2 id="clear-data-title">Clear browsing data and cookies</h2>

			<div class="range">
				<label for="clear-data-range">When:</label>
				<select id="clear-data-range" value={use(this.range)}>
					{Object.entries(TIME_RANGES).map(([id, { name }]) => (
						<option value={id}>{name}</option>
					))}
				</select>
			</div>

			<div class="items">
				<div class="item">
					<Checkbox id="clear-data-history" value={use(this.history)} />
					<label for="clear-data-history">
						<span>Browsing history</span>
						<span class="description">
							{count("page", (since) => profileService.countHistory(since))}
						</span>
					</label>
				</div>
				<div class="item">
					<Checkbox id="clear-data-cookies" value={use(this.cookies)} />
					<label for="clear-data-cookies">
						<span>Cookies</span>
						<span class="description">
							{count("cookie", (since) =>
								profileService.cookieJar.countSince(since)
							)}
						</span>
					</label>
				</div>
				<div class="item">
					<Checkbox id="clear-data-cache" value={use(this.cache)} />
					<label for="clear-data-cache">
						<span>Temporary cached files and pages</span>
						<span class="description">{cachedFiles}</span>
					</label>
				</div>
				<div class="item">
					<Checkbox id="clear-data-downloads" value={use(this.downloads)} />
					<label for="clear-data-downloads">
						<span>Download history</span>
						<span class="description">
							{count("download", (since) =>
								downloadsService.countHistory(since)
							)}
						</span>
					</label>
				</div>
			</div>

			<p class="message" role="status">
				{use(this.range, this.failed).map(([range, failed]) =>
					failed
						? "Some data could not be cleared. Please try again."
						: range === "everything"
							? "All selected items will be cleared. This action cannot be undone."
							: ""
				)}
			</p>

			<div class="buttons">
				<Button on:click={close}>Cancel</Button>
				<Button
					variant="primary"
					on:click={clear}
					disabled={use(
						this.clearing,
						this.history,
						this.downloads,
						this.cookies,
						this.cache
					).map(
						([clearing, ...selected]) => clearing || !selected.some(Boolean)
					)}
				>
					Clear
				</Button>
			</div>
		</dialog>
	);
}

ClearDataDialog.style = css`
	:scope {
		width: min(30rem, calc(100vw - 2rem));
		max-height: calc(100vh - 2rem);
		box-sizing: border-box;
		margin: auto;
		padding: var(--space-xxl);
		overflow-y: auto;
		background: var(--toolbar);
		color: var(--toolbar_text);
		border: 1px solid var(--popup_border);
		border-radius: var(--radius-xl);
		box-shadow: 0 0.5rem 2rem rgb(0 0 0 / 35%);
		font-size: 0.95rem;
	}
	:scope::backdrop {
		background: rgb(0 0 0 / 50%);
	}

	h2 {
		margin: 0 0 var(--space-xxl);
		font-size: 1.15rem;
		font-weight: 600;
	}

	.range {
		display: flex;
		align-items: center;
		gap: var(--space-md);
		margin-bottom: var(--space-xxl);
	}
	select {
		flex: 1;
		padding: var(--space-md);
		font: inherit;
		background: var(--toolbar_field);
		color: var(--toolbar_field_text);
		border: 1px solid var(--text-20);
		border-radius: var(--radius-md);
	}
	select:focus-visible {
		outline: 2px solid var(--tab_line);
		outline-offset: 1px;
	}

	.items {
		display: flex;
		flex-direction: column;
		gap: var(--space-xl);
	}
	.item {
		display: flex;
		align-items: flex-start;
		gap: var(--space-md);
	}
	.item label {
		flex: 1;
		display: flex;
		flex-direction: column;
		gap: var(--space-xxs);
		line-height: 1.3;
	}
	.description {
		font-size: 0.85em;
		color: var(--text-70);
	}

	.message {
		margin: var(--space-xl) 0 0;
		padding: var(--space-md) var(--space-lg);
		background: var(--text-8);
		border-radius: var(--radius-md);
		font-size: 0.85em;
	}
	.message:empty {
		display: none;
	}

	.buttons {
		display: flex;
		justify-content: flex-end;
		gap: var(--space-md);
		margin-top: var(--space-xxl);
	}
`;
