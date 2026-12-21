import { createState, stateListen } from "dreamland/core";
import type { Stateful } from "dreamland/core";
import type { ThemeId } from "../themes";
import type { AVAILABLE_SEARCH_ENGINES } from "@components/Omnibar/suggestions";
import type { AnimationStyle, IconSet, Roundness, TabStyle } from "../tweaks";
import { Service } from "./Service";

export type Settings = {
	tabLayout: "horizontal" | "bottom" | "hybrid" | "vertical" | "compact";
	verticalTabJustify: "left" | "right";
	sidebarWidth: number | null;
	// Hybrid layout only: shrink the sidebar to a favicon-only strip.
	sidebarCollapsed: boolean;
	// Hybrid layout only: hovering the collapsed strip expands it over the page.
	sidebarExpandOnHover: boolean;
	uiProfile: "default" | "compact" | "touch";
	// Style tweaks. Independent axes, each with a build-time configurable
	// default; see ../tweaks.ts.
	roundness: Roundness;
	tabStyle: TabStyle;
	iconSet: IconSet;
	animations: AnimationStyle;
	themeId: ThemeId;
	// Used instead of themeId while followSystemTheme is on.
	followSystemTheme: boolean;
	lightThemeId: ThemeId;
	darkThemeId: ThemeId;
	startupPage: "new-tab" | "continue";
	defaultZoom: number;
	showBookmarksBar: boolean;
	defaultSearchEngine: keyof typeof AVAILABLE_SEARCH_ENGINES;
	searchSuggestionsEnabled: boolean;
	blockTrackers: boolean;
	clearHistoryOnExit: boolean;
	doNotTrack: boolean;
	extensionsDevMode: boolean;
};

export type TabLayoutMode = Settings["tabLayout"];

export type SettingsServiceState = {
	settings: {
		tabLayout: "horizontal" | "bottom" | "hybrid" | "vertical" | "compact";
		verticalTabJustify: "left" | "right";
		sidebarWidth: number | null;
		sidebarCollapsed: boolean;
		sidebarExpandOnHover: boolean;
		themeId: ThemeId;
		followSystemTheme: boolean;
		lightThemeId: ThemeId;
		darkThemeId: ThemeId;
		uiProfile: "default" | "compact" | "touch";
		roundness: Roundness;
		tabStyle: TabStyle;
		iconSet: IconSet;
		animations: AnimationStyle;
		startupPage: "new-tab" | "continue";
		defaultZoom: number;
		showBookmarksBar: boolean;
		defaultSearchEngine: keyof typeof AVAILABLE_SEARCH_ENGINES;
		searchSuggestionsEnabled: boolean;
		blockTrackers: boolean;
		clearHistoryOnExit: boolean;
		doNotTrack: boolean;
		extensionsDevMode: boolean;
	};
};

export class SettingsService extends Service {
	public settings: Stateful<Settings>;

	constructor(data: SettingsServiceState | null) {
		super();
		this.settings = createState({ ...__DEFAULT_SETTINGS__, ...data?.settings });
		let oldvalues: Map<any, any> = new Map();
		stateListen(this.settings, (newvalue, prop) => {
			if (oldvalues.get(prop) === newvalue) return;
			this.markDirty();
			oldvalues.set(prop, newvalue);
		});
	}

	save(): SettingsServiceState {
		return {
			settings: {
				tabLayout: this.settings.tabLayout,
				verticalTabJustify: this.settings.verticalTabJustify,
				sidebarWidth: this.settings.sidebarWidth,
				sidebarCollapsed: this.settings.sidebarCollapsed,
				sidebarExpandOnHover: this.settings.sidebarExpandOnHover,
				themeId: this.settings.themeId,
				followSystemTheme: this.settings.followSystemTheme,
				lightThemeId: this.settings.lightThemeId,
				darkThemeId: this.settings.darkThemeId,
				uiProfile: this.settings.uiProfile,
				roundness: this.settings.roundness,
				tabStyle: this.settings.tabStyle,
				iconSet: this.settings.iconSet,
				animations: this.settings.animations,
				startupPage: this.settings.startupPage,
				defaultZoom: this.settings.defaultZoom,
				showBookmarksBar: this.settings.showBookmarksBar,
				defaultSearchEngine: this.settings.defaultSearchEngine,
				searchSuggestionsEnabled: this.settings.searchSuggestionsEnabled,
				blockTrackers: this.settings.blockTrackers,
				clearHistoryOnExit: this.settings.clearHistoryOnExit,
				doNotTrack: this.settings.doNotTrack,
				extensionsDevMode: this.settings.extensionsDevMode,
			},
		};
	}
}
