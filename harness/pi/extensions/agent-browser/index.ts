import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "@sinclair/typebox";
import {
	deriveStableSessionId,
	getBinaryInfo,
	isBrowserSessionActive,
	readImageAttachment,
	resolveAgentBrowserConfig,
	runAgentBrowser,
	type AgentBrowserCommandResult,
} from "./client.js";

const baseDir = dirname(fileURLToPath(import.meta.url));
const EPHEMERAL_STATE_ENTRY = "agent-browser-state";
const DEFAULT_ACTION_TIMEOUT_MS = 120_000;
const WAIT_TIMEOUT_BUFFER_MS = 30_000;
const MAX_WAIT_TIMEOUT_MS = 10 * 60_000;

const ACTIONS = [
	"open",
	"search_web",
	"snapshot",
	"click",
	"fill",
	"press",
	"wait_for",
	"back",
	"forward",
	"reload_page",
	"get_text",
	"get_page_text",
	"get_url",
	"get_title",
	"screenshot",
	"tab_list",
	"tab_new",
	"tab_switch",
	"tab_close",
	"close_session",
] as const;
const SEARCH_ENGINES = ["duckduckgo", "brave", "google", "bing"] as const;
const LOAD_STATES = ["load", "domcontentloaded", "networkidle"] as const;
const ELEMENT_WAIT_STATES = ["visible", "hidden", "attached", "detached"] as const;
const NAVIGATION_ACTIONS = new Set(["open", "search_web", "back", "forward", "reload_page"] as const);
const TOOL_PARAMS = Type.Object({
	action: StringEnum(ACTIONS),
	url: Type.Optional(Type.String({ description: "URL for open or tab_new." })),
	query: Type.Optional(Type.String({ description: "Search query for action=search_web." })),
	site: Type.Optional(
		Type.String({ description: "Optional site/domain restriction for action=search_web, e.g. docs.github.com." }),
	),
	searchEngine: Type.Optional(StringEnum(SEARCH_ENGINES)),
	target: Type.Optional(Type.String({ description: "Element ref like @e2 or a selector, depending on the action." })),
	text: Type.Optional(Type.String({ description: "Text for fill or wait_for text mode." })),
	key: Type.Optional(Type.String({ description: "Key for press, for example Enter or Tab." })),
	milliseconds: Type.Optional(
		Type.Number({ description: "Milliseconds to wait when action=wait_for and using a fixed delay." }),
	),
	loadState: Type.Optional(StringEnum(LOAD_STATES)),
	waitState: Type.Optional(StringEnum(ELEMENT_WAIT_STATES)),
	urlPattern: Type.Optional(Type.String({ description: "URL pattern for wait_for, e.g. **/dashboard." })),
	interactiveOnly: Type.Optional(
		Type.Boolean({ description: "For snapshot: show interactive elements only. Default: true." }),
	),
	includeUrls: Type.Optional(
		Type.Boolean({ description: "For snapshot: include href URLs for link elements." }),
	),
	compact: Type.Optional(Type.Boolean({ description: "For snapshot: remove empty structural elements. Default: true." })),
	depth: Type.Optional(Type.Number({ description: "For snapshot: limit tree depth." })),
	selector: Type.Optional(
		Type.String({ description: "Optional selector scope for snapshot, or selector target for wait_for." }),
	),
	annotate: Type.Optional(
		Type.Boolean({ description: "For screenshot: annotate interactive elements with labels matching @eN refs." }),
	),
	fullPage: Type.Optional(Type.Boolean({ description: "For screenshot: capture the full page." })),
	tabTarget: Type.Optional(Type.String({ description: "Tab id or label for tab_switch or tab_close." })),
	label: Type.Optional(Type.String({ description: "Optional label for tab_new." })),
});

type ToolParams = Static<typeof TOOL_PARAMS>;

type AgentBrowserStateEntry = {
	ephemeralSessionId?: string;
};

export default function agentBrowserExtension(pi: ExtensionAPI) {
	let currentBrowserSessionId: string | undefined;

	pi.registerFlag("agent-browser-bin", {
		description: "Path to the agent-browser binary",
		type: "string",
	});
	pi.registerFlag("agent-browser-keep-session", {
		description: "Keep the mapped agent-browser session alive when pi switches or exits",
		type: "boolean",
		default: false,
	});
	pi.registerFlag("agent-browser-persist-state", {
		description: "Also map the pi session to agent-browser --session-name for persisted cookies/storage",
		type: "boolean",
		default: false,
	});
	pi.registerFlag("agent-browser-allowed-domains", {
		description: "Comma-separated domain allowlist passed to agent-browser --allowed-domains",
		type: "string",
	});

	pi.on("resources_discover", async () => {
		return {
			skillPaths: [join(baseDir, "SKILL.md")],
		};
	});

	pi.on("session_start", async (_event, ctx) => {
		await refreshBrowserStatus(ctx);
	});

	pi.on("session_shutdown", async (event) => {
		if (!currentBrowserSessionId) return;
		if (event.reason === "reload") return;
		if (resolveAgentBrowserConfig(pi).keepSession) return;

		try {
			await runAgentBrowser(pi, currentBrowserSessionId, ["close"], { timeoutMs: 30_000 });
		} catch {
			// Ignore shutdown cleanup failures. The browser may already be gone.
		}
	});

	pi.registerCommand("browser-status", {
		description: "Show agent-browser integration status",
		handler: async (_args, ctx) => {
			const sessionId = ensureBrowserSessionId(ctx);
			const config = resolveAgentBrowserConfig(pi);
			try {
				const [binary, active] = await Promise.all([
					getBinaryInfo(pi, ctx.signal),
					isBrowserSessionActive(pi, sessionId, ctx.signal),
				]);
				const lines = [
					`agent-browser: ${binary.version}`,
					`binary: ${binary.bin}`,
					`browser session: ${sessionId}`,
					`session active: ${active ? "yes" : "no"}`,
					`persist state: ${config.persistState ? "yes" : "no"}`,
					`keep session on shutdown: ${config.keepSession ? "yes" : "no"}`,
					`allowed domains: ${config.allowedDomains ?? "(not set)"}`,
				];
				ctx.ui.notify(lines.join("\n"), "info");
			} catch (error) {
				ctx.ui.notify(getErrorMessage(error), "error");
			}
		},
	});

	pi.registerCommand("browser-close", {
		description: "Close the mapped agent-browser session for this pi session",
		handler: async (_args, ctx) => {
			const sessionId = ensureBrowserSessionId(ctx);
			try {
				await runAgentBrowser(pi, sessionId, ["close"], {
					signal: ctx.signal,
					timeoutMs: 30_000,
				});
				setBrowserStatus(ctx, sessionId, false);
				ctx.ui.notify(`Closed browser session ${sessionId}.`, "info");
			} catch (error) {
				ctx.ui.notify(getErrorMessage(error), "error");
			}
		},
	});

	pi.registerTool({
		name: "agent_browser",
		label: "Agent Browser",
		description:
			"Control the local agent-browser CLI through a small, safe action set for real-browser tasks on public pages that do not require authorization: navigate pages, search from within a browser session, operate interactive UIs, inspect browser-rendered content, manage tabs, take screenshots, and close the mapped browser session. Do not use for Jira, BrowserStack, GitLab, or any service/account/admin/private page that requires login or existing authenticated browser state. Requires agent-browser to be installed locally.",
		promptSnippet:
			"Use this tool only for unauthenticated real-browser tasks: public navigation, browser-based search, UI interaction, page inspection, tab management, and screenshots.",
		promptGuidelines: [
			"Use `agent_browser` only when the task requires a real browser session on a public page with no authorization or existing login state required.",
			"Do not use `agent_browser` for Jira, BrowserStack, GitLab, or any service/account/admin/private page that requires login; use service-specific tools/APIs or ask the user for a non-browser path instead.",
			"For public browser work, start with `action=open` or `action=search_web`, then `action=snapshot` before clicking or filling anything.",
			"Prefer refs like `@e2` from the latest snapshot over brittle selectors whenever possible.",
			"After a click, fill, press, back, forward, reload, or wait that may change the page, call `snapshot` again before further interactions.",
			"Use `get_page_text`, `get_title`, and `get_url` to inspect the current page after navigation.",
		],
		parameters: TOOL_PARAMS,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const sessionId = ensureBrowserSessionId(ctx);
			const commandArgs = buildCommandArgs(params);
			const timeoutMs = getTimeoutMs(params);
			const result = await runAgentBrowser(pi, sessionId, commandArgs, {
				signal,
				timeoutMs,
			});

			setBrowserStatus(ctx, sessionId, params.action !== "close_session");

			let postWaitResult: AgentBrowserCommandResult | undefined;
			const followUpLoadState = getFollowUpLoadState(params);
			if (followUpLoadState) {
				postWaitResult = await runAgentBrowser(pi, sessionId, ["wait", "--load", followUpLoadState], {
					signal,
					timeoutMs: DEFAULT_ACTION_TIMEOUT_MS,
				});
			}

			return formatToolResult(params, sessionId, result, postWaitResult);
		},
	});

	function setBrowserStatus(ctx: ExtensionContext, sessionId: string, active: boolean): void {
		if (!ctx.hasUI) return;
		ctx.ui.setStatus("agent-browser", active ? formatStatus(ctx, sessionId, pi) : undefined);
	}

	async function refreshBrowserStatus(ctx: ExtensionContext): Promise<void> {
		if (!ctx.hasUI) return;
		const sessionId = ensureBrowserSessionId(ctx);
		try {
			const active = await isBrowserSessionActive(pi, sessionId, ctx.signal);
			setBrowserStatus(ctx, sessionId, active);
		} catch {
			setBrowserStatus(ctx, sessionId, false);
		}
	}

	function ensureBrowserSessionId(ctx?: ExtensionContext): string {
		if (currentBrowserSessionId) return currentBrowserSessionId;

		const sessionFile = ctx?.sessionManager.getSessionFile();
		if (sessionFile) {
			currentBrowserSessionId = deriveStableSessionId(`session-file:${sessionFile}`);
			return currentBrowserSessionId;
		}

		const persisted = ctx ? readPersistedEphemeralSessionId(ctx) : undefined;
		if (persisted) {
			currentBrowserSessionId = persisted;
			return currentBrowserSessionId;
		}

		currentBrowserSessionId = deriveStableSessionId(`ephemeral:${randomUUID()}`);
		if (ctx) {
			pi.appendEntry(EPHEMERAL_STATE_ENTRY, { ephemeralSessionId: currentBrowserSessionId });
		}
		return currentBrowserSessionId;
	}
}

function readPersistedEphemeralSessionId(ctx: ExtensionContext): string | undefined {
	const entries = [...ctx.sessionManager.getEntries()].reverse();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== EPHEMERAL_STATE_ENTRY) continue;
		const data = entry.data as AgentBrowserStateEntry | undefined;
		if (data?.ephemeralSessionId) return data.ephemeralSessionId;
	}
	return undefined;
}

function formatStatus(ctx: ExtensionContext, sessionId: string, pi: ExtensionAPI): string {
	const config = resolveAgentBrowserConfig(pi);
	const suffixes = [config.persistState ? "state" : undefined, config.keepSession ? "keep" : undefined].filter(Boolean);
	const suffix = suffixes.length > 0 ? ` ${ctx.ui.theme.fg("muted", `[${suffixes.join(",")}]`)}` : "";
	return `${ctx.ui.theme.fg("accent", `🌐 ${sessionId}`)}${suffix}`;
}

function buildCommandArgs(params: ToolParams): string[] {
	switch (params.action) {
		case "open":
			return ["open", requireString(params.url, "url is required for action=open")];
		case "search_web":
			return [
				"open",
				buildSearchUrl(
					requireString(params.query, "query is required for action=search_web"),
					params.searchEngine,
					params.site,
				),
			];
		case "snapshot": {
			const args = ["snapshot"];
			if (params.interactiveOnly !== false) args.push("-i");
			if (params.includeUrls) args.push("--urls");
			if (params.compact !== false) args.push("-c");
			if (params.depth != null) args.push("-d", String(params.depth));
			if (params.selector) args.push("-s", params.selector);
			return args;
		}
		case "click":
			return ["click", requireString(params.target, "target is required for action=click")];
		case "fill":
			return [
				"fill",
				requireString(params.target, "target is required for action=fill"),
				requireString(params.text, "text is required for action=fill"),
			];
		case "press":
			return ["press", requireString(params.key, "key is required for action=press")];
		case "wait_for":
			return buildWaitArgs(params);
		case "back":
			return ["back"];
		case "forward":
			return ["forward"];
		case "reload_page":
			return ["reload"];
		case "get_text":
			return ["get", "text", requireString(params.target, "target is required for action=get_text")];
		case "get_page_text":
			return ["get", "text", params.target?.trim() || "body"];
		case "get_url":
			return ["get", "url"];
		case "get_title":
			return ["get", "title"];
		case "screenshot": {
			const args = ["screenshot"];
			if (params.annotate) args.push("--annotate");
			if (params.fullPage) args.push("--full");
			return args;
		}
		case "tab_list":
			return ["tab"];
		case "tab_new": {
			const args = ["tab", "new"];
			if (params.label) args.push("--label", params.label);
			if (params.url) args.push(params.url);
			return args;
		}
		case "tab_switch":
			return ["tab", requireString(params.tabTarget, "tabTarget is required for action=tab_switch")];
		case "tab_close": {
			const args = ["tab", "close"];
			if (params.tabTarget) args.push(params.tabTarget);
			return args;
		}
		case "close_session":
			return ["close"];
	}
}

function buildSearchUrl(query: string, searchEngine: ToolParams["searchEngine"], site?: string): string {
	const engine = searchEngine ?? "duckduckgo";
	const effectiveQuery = buildSearchQuery(query, site);

	if (engine === "duckduckgo") {
		const params = new URLSearchParams({ q: effectiveQuery, ia: "web" });
		return `https://duckduckgo.com/?${params.toString()}`;
	}
	if (engine === "brave") {
		const params = new URLSearchParams({ q: effectiveQuery });
		return `https://search.brave.com/search?${params.toString()}`;
	}
	if (engine === "google") {
		const params = new URLSearchParams({ q: effectiveQuery });
		return `https://www.google.com/search?${params.toString()}`;
	}

	const params = new URLSearchParams({ q: effectiveQuery });
	return `https://www.bing.com/search?${params.toString()}`;
}

function buildSearchQuery(query: string, site?: string): string {
	const trimmedQuery = query.trim();
	const normalizedSite = normalizeSiteFilter(site);
	return normalizedSite ? `${trimmedQuery} site:${normalizedSite}` : trimmedQuery;
}

function normalizeSiteFilter(site?: string): string | undefined {
	if (!site) return undefined;
	const trimmed = site.trim().replace(/\/$/, "");
	if (!trimmed) return undefined;

	if (/^https?:\/\//i.test(trimmed)) {
		try {
			const url = new URL(trimmed);
			return `${url.hostname}${url.pathname}`.replace(/\/$/, "");
		} catch {
			return trimmed;
		}
	}

	return trimmed;
}

function buildWaitArgs(params: ToolParams): string[] {
	const conditions = [
		params.milliseconds != null ? "milliseconds" : undefined,
		params.selector ? "selector" : undefined,
		params.text ? "text" : undefined,
		params.urlPattern ? "urlPattern" : undefined,
		params.loadState ? "loadState" : undefined,
	].filter(Boolean);

	if (conditions.length === 0) {
		throw new Error(
			"action=wait_for needs exactly one wait condition: milliseconds, selector, text, urlPattern, or loadState.",
		);
	}
	if (conditions.length > 1) {
		throw new Error(
			`action=wait_for accepts exactly one wait condition, but received: ${conditions.join(", ")}.`,
		);
	}

	if (params.milliseconds != null) {
		return ["wait", String(params.milliseconds)];
	}
	if (params.selector) {
		const args = ["wait", params.selector];
		if (params.waitState) args.push("--state", params.waitState);
		return args;
	}
	if (params.text) return ["wait", "--text", params.text];
	if (params.urlPattern) return ["wait", "--url", params.urlPattern];
	return ["wait", "--load", requireString(params.loadState, "loadState is required for action=wait_for")];
}

function getFollowUpLoadState(params: ToolParams): ToolParams["loadState"] | undefined {
	return NAVIGATION_ACTIONS.has(params.action) ? params.loadState : undefined;
}

function getTimeoutMs(params: ToolParams): number {
	if (params.action === "wait_for" && params.milliseconds != null) {
		return Math.min(
			Math.max(DEFAULT_ACTION_TIMEOUT_MS, params.milliseconds + WAIT_TIMEOUT_BUFFER_MS),
			MAX_WAIT_TIMEOUT_MS,
		);
	}
	return DEFAULT_ACTION_TIMEOUT_MS;
}

async function formatToolResult(
	params: ToolParams,
	sessionId: string,
	result: AgentBrowserCommandResult,
	postWaitResult?: AgentBrowserCommandResult,
): Promise<{ content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; details: Record<string, unknown> }> {
	const warningText = formatWarning(result.envelope.warning);
	const details: Record<string, unknown> = {
		action: params.action,
		sessionId,
		args: result.args,
		data: result.envelope.data,
		warning: result.envelope.warning,
		postWait: postWaitResult?.envelope.data,
	};

	switch (params.action) {
		case "open": {
			const data = result.envelope.data as { title?: string; url?: string };
			return textResult(
				withWarning(
					[
						`Opened ${data.url ?? params.url ?? "page"}.`,
						data.title ? `Title: ${data.title}` : undefined,
						params.loadState ? `Waited for ${params.loadState}.` : undefined,
					],
					warningText,
				),
				details,
			);
		}
		case "search_web": {
			const data = result.envelope.data as { title?: string; url?: string };
			const engine = params.searchEngine ?? "duckduckgo";
			return textResult(
				withWarning(
					[
						`Opened ${engine} search results for: ${params.query ?? "(query missing)"}`,
						params.site ? `Site filter: ${normalizeSiteFilter(params.site)}` : undefined,
						data.url ? `URL: ${data.url}` : undefined,
						data.title ? `Title: ${data.title}` : undefined,
						params.loadState ? `Waited for ${params.loadState}.` : undefined,
					],
					warningText,
				),
				details,
			);
		}
		case "snapshot": {
			const data = result.envelope.data as { origin?: string; snapshot?: string; refs?: Record<string, unknown> };
			const refCount = Object.keys(data.refs ?? {}).length;
			return textResult(
				withWarning(
					[
						data.origin ? `Origin: ${data.origin}` : undefined,
						`Interactive refs: ${refCount}`,
						"",
						data.snapshot ?? "(empty snapshot)",
					],
					warningText,
				),
				details,
			);
		}
		case "click":
			return textResult(withWarning([`Clicked ${params.target}.`], warningText), details);
		case "fill":
			return textResult(withWarning([`Filled ${params.target}.`], warningText), details);
		case "press":
			return textResult(withWarning([`Pressed ${params.key}.`], warningText), details);
		case "wait_for":
			return textResult(withWarning([`Wait condition completed.`], warningText), details);
		case "back":
			return textResult(
				withWarning([`Navigated back.`, params.loadState ? `Waited for ${params.loadState}.` : undefined], warningText),
				details,
			);
		case "forward":
			return textResult(
				withWarning([`Navigated forward.`, params.loadState ? `Waited for ${params.loadState}.` : undefined], warningText),
				details,
			);
		case "reload_page":
			return textResult(
				withWarning([`Reloaded the current page.`, params.loadState ? `Waited for ${params.loadState}.` : undefined], warningText),
				details,
			);
		case "get_text": {
			const data = result.envelope.data as { origin?: string; text?: string };
			return textResult(
				withWarning([data.origin ? `Origin: ${data.origin}` : undefined, "", data.text ?? ""], warningText),
				details,
			);
		}
		case "get_page_text": {
			const data = result.envelope.data as { origin?: string; text?: string };
			return textResult(
				withWarning(
					[
						data.origin ? `Origin: ${data.origin}` : undefined,
						`Extracted page text from ${params.target?.trim() || "body"}.`,
						"",
						data.text ?? "",
					],
					warningText,
				),
				details,
			);
		}
		case "get_url": {
			const data = result.envelope.data as { url?: string };
			return textResult(withWarning([`Current URL: ${data.url ?? "(unknown)"}`], warningText), details);
		}
		case "get_title": {
			const data = result.envelope.data as { title?: string };
			return textResult(withWarning([`Title: ${data.title ?? "(unknown)"}`], warningText), details);
		}
		case "screenshot": {
			const data = result.envelope.data as { path?: string };
			const path = requireString(data.path, "agent-browser did not return a screenshot path");
			const image = await readImageAttachment(path);
			return {
				content: [
					{ type: "text", text: withWarning([`Screenshot saved to ${path}.`], warningText) },
					{ type: "image", data: image.data, mimeType: image.mimeType },
				],
				details: { ...details, path, mimeType: image.mimeType },
			};
		}
		case "tab_list": {
			const data = result.envelope.data as {
				tabs?: Array<{ active?: boolean; tabId?: string; label?: string | null; title?: string; url?: string }>;
			};
			const lines = (data.tabs ?? []).map((tab) => {
				const active = tab.active ? "*" : "-";
				const label = tab.label ? ` (${tab.label})` : "";
				return `${active} ${tab.tabId ?? "?"}${label}: ${tab.title ?? "(untitled)"} — ${tab.url ?? "(no url)"}`;
			});
			return textResult(withWarning([lines.length > 0 ? lines.join("\n") : "No tabs."], warningText), details);
		}
		case "tab_new": {
			const data = result.envelope.data as { tabId?: string; url?: string; total?: number; label?: string | null };
			return textResult(
				withWarning(
					[
						`Opened tab ${data.tabId ?? "(unknown)"}${data.label ? ` (${data.label})` : ""}.`,
						data.url ? `URL: ${data.url}` : undefined,
						data.total != null ? `Total tabs: ${data.total}` : undefined,
					],
					warningText,
				),
				details,
			);
		}
		case "tab_switch": {
			const data = result.envelope.data as { tabId?: string; title?: string; url?: string; label?: string | null };
			return textResult(
				withWarning(
					[
						`Switched to ${data.tabId ?? params.tabTarget ?? "tab"}${data.label ? ` (${data.label})` : ""}.`,
						data.title ? `Title: ${data.title}` : undefined,
						data.url ? `URL: ${data.url}` : undefined,
					],
					warningText,
				),
				details,
			);
		}
		case "tab_close":
			return textResult(withWarning([`Closed tab ${params.tabTarget ?? "(current tab)"}.`], warningText), details);
		case "close_session":
			return textResult(withWarning([`Closed browser session ${sessionId}.`], warningText), details);
	}
}

function textResult(text: string, details: Record<string, unknown>) {
	return {
		content: [{ type: "text", text }],
		details,
	};
}

function requireString(value: string | undefined, message: string): string {
	if (typeof value !== "string" || value.trim().length === 0) throw new Error(message);
	return value;
}

function withWarning(lines: Array<string | undefined>, warningText?: string): string {
	const text = lines.filter((line): line is string => typeof line === "string").join("\n").trim();
	if (!warningText) return text;
	return `${text}\n\nWarning: ${warningText}`.trim();
}

function formatWarning(warning: unknown): string | undefined {
	if (warning == null) return undefined;
	if (typeof warning === "string") return warning;
	try {
		return JSON.stringify(warning, null, 2);
	} catch {
		return String(warning);
	}
}

function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error ?? "Unknown error");
}
