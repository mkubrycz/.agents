import { readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateHead,
	withFileMutationQueue,
	type TruncationResult,
} from "@earendil-works/pi-coding-agent";

const DEFAULT_OLLAMA_HOST = "http://127.0.0.1:11434";
const DEFAULT_MAX_RESULTS = 5;
const MAX_RESULTS_LIMIT = 10;

type SearchResult = {
	title?: string;
	url?: string;
	content?: string;
	snippet?: string;
	description?: string;
	[key: string]: unknown;
};

type FetchResult = {
	title?: string;
	url?: string;
	content?: string;
	markdown?: string;
	text?: string;
	links?: string[];
	[key: string]: unknown;
};

type ToolDetails = {
	host: string;
	endpoint: string;
	truncation?: TruncationResult;
	fullOutputPath?: string;
	[key: string]: unknown;
};

function readEnvValue(name: string): string | undefined {
	if (process.env[name]) return process.env[name];

	const envPath = join(homedir(), ".pi", "agent", ".env");
	let envText = "";

	try {
		envText = readFileSync(envPath, "utf8");
	} catch {
		return undefined;
	}

	for (const line of envText.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;

		const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
		if (!match || match[1] !== name) continue;

		const value = match[2].trim();
		if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
			return value.slice(1, -1);
		}

		return value.replace(/\s+#.*$/, "");
	}

	return undefined;
}

function normalizeHost(host: string | undefined): string {
	const raw = (host ?? DEFAULT_OLLAMA_HOST).trim();
	const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
	return withScheme.replace(/\/+$/, "");
}

function getOllamaHost(): string {
	return normalizeHost(readEnvValue("PI_OLLAMA_HOST") ?? readEnvValue("OLLAMA_HOST"));
}

function asErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isConnectionFailure(error: unknown): boolean {
	const anyError = error as { code?: unknown; cause?: { code?: unknown }; message?: unknown };
	return (
		anyError.code === "ECONNREFUSED" ||
		anyError.cause?.code === "ECONNREFUSED" ||
		(typeof anyError.message === "string" && anyError.message.includes("ECONNREFUSED"))
	);
}

function stringify(value: unknown): string {
	return JSON.stringify(value, null, 2);
}

function coerceSearchResults(data: unknown): SearchResult[] | undefined {
	if (Array.isArray(data)) return data as SearchResult[];
	if (!data || typeof data !== "object") return undefined;

	const record = data as Record<string, unknown>;
	const candidates = [record.results, record.web_search, record.data];
	for (const candidate of candidates) {
		if (Array.isArray(candidate)) return candidate as SearchResult[];
		if (candidate && typeof candidate === "object" && Array.isArray((candidate as Record<string, unknown>).results)) {
			return (candidate as Record<string, unknown>).results as SearchResult[];
		}
	}

	return undefined;
}

function formatSearchResponse(data: unknown): string {
	const results = coerceSearchResults(data);
	if (!results) return stringify(data);
	if (results.length === 0) return "No results found.";

	return results
		.map((result, index) => {
			const title = result.title || "Untitled";
			const url = result.url ? `\n   URL: ${result.url}` : "";
			const summary = result.content ?? result.snippet ?? result.description;
			const body = summary ? `\n   ${summary}` : "";
			return `${index + 1}. ${title}${url}${body}`;
		})
		.join("\n\n");
}

function coerceFetchResult(data: unknown): FetchResult | undefined {
	if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
	return data as FetchResult;
}

function formatFetchResponse(data: unknown): string {
	const document = coerceFetchResult(data);
	if (!document) return stringify(data);

	const content = document.markdown ?? document.content ?? document.text ?? "No content returned.";
	const lines = [
		document.title ? `Title: ${document.title}` : undefined,
		document.url ? `URL: ${document.url}` : undefined,
		"",
		"Content:",
		content,
	].filter((line): line is string => line !== undefined);

	if (Array.isArray(document.links)) {
		lines.push("", `Links found: ${document.links.length}`);
		lines.push(...document.links.slice(0, 10).map((link) => `  - ${link}`));
	}

	return lines.join("\n");
}

async function truncateForTool(text: string, details: ToolDetails): Promise<string> {
	const truncation = truncateHead(text, {
		maxLines: DEFAULT_MAX_LINES,
		maxBytes: DEFAULT_MAX_BYTES,
	});

	if (!truncation.truncated) return truncation.content;

	const tempDir = await mkdtemp(join(tmpdir(), "pi-ollama-web-"));
	const tempFile = join(tempDir, "output.txt");
	await withFileMutationQueue(tempFile, async () => {
		await writeFile(tempFile, text, "utf8");
	});

	details.truncation = truncation;
	details.fullOutputPath = tempFile;

	const omittedLines = truncation.totalLines - truncation.outputLines;
	const omittedBytes = truncation.totalBytes - truncation.outputBytes;
	return `${truncation.content}\n\n[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(
		truncation.outputBytes,
	)} of ${formatSize(truncation.totalBytes)}). ${omittedLines} lines (${formatSize(
		omittedBytes,
	)}) omitted. Full output saved to: ${tempFile}]`;
}

async function postOllamaApi(
	host: string,
	apiName: "web_search" | "web_fetch",
	body: unknown,
	signal?: AbortSignal,
): Promise<{ data: unknown; endpoint: string }> {
	const endpoints = [`/api/${apiName}`, `/api/experimental/${apiName}`];
	let notFoundMessage: string | undefined;

	for (const endpoint of endpoints) {
		let response: Response;
		try {
			response = await fetch(`${host}${endpoint}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
				signal,
			});
		} catch (error) {
			if (isConnectionFailure(error)) {
				throw new Error(`Could not connect to Ollama at ${host}. Make sure Ollama is running on the expected port.`);
			}
			throw error;
		}

		if (response.ok) {
			return { data: (await response.json()) as unknown, endpoint };
		}

		const errorText = await response.text().catch(() => "");
		if (response.status === 404) {
			notFoundMessage = errorText || response.statusText;
			continue;
		}
		if (response.status === 401 || response.status === 403) {
			throw new Error(
				`Ollama ${apiName} is not authorized (status ${response.status}). Run \`ollama signin\` in a terminal, then retry. ${errorText}`.trim(),
			);
		}

		throw new Error(`Ollama ${apiName} API error at ${endpoint} (status ${response.status}): ${errorText || response.statusText}`);
	}

	throw new Error(
		`Ollama ${apiName} API was not found at ${host}. Tried ${endpoints.join(
			" and ",
		)}. Is this an Ollama version with web search/fetch support? ${notFoundMessage ?? ""}`.trim(),
	);
}

function normalizeMaxResults(value: number | undefined): number {
	if (value === undefined) return DEFAULT_MAX_RESULTS;
	if (!Number.isFinite(value)) throw new Error("max_results must be a finite number.");
	return Math.max(1, Math.min(MAX_RESULTS_LIMIT, Math.floor(value)));
}

export default function ollamaWeb(pi: ExtensionAPI) {
	pi.registerTool({
		name: "web_search",
		label: "Ollama Web Search",
		description:
			"Search the web for current information using the local Ollama web_search API. Defaults to http://127.0.0.1:11434; override with PI_OLLAMA_HOST or OLLAMA_HOST.",
		promptSnippet: "Search the web with the local Ollama web_search API.",
		promptGuidelines: [
			"Use web_search when the user asks for current web information, discovery, or sources beyond the local workspace.",
			"Use web_fetch after web_search when a search snippet is insufficient and you need the readable content of a specific result URL.",
			"When using web_search, include source URLs from the results in the answer when they matter.",
		],
		parameters: Type.Object({
			query: Type.String({ description: "The search query to execute." }),
			max_results: Type.Optional(
				Type.Number({ description: `Maximum number of search results to return. Defaults to ${DEFAULT_MAX_RESULTS}; capped at ${MAX_RESULTS_LIMIT}.` }),
			),
		}),
		async execute(_toolCallId, params, signal, onUpdate) {
			const host = getOllamaHost();
			const maxResults = normalizeMaxResults(params.max_results);

			onUpdate?.({
				content: [{ type: "text", text: `Searching with Ollama for: ${params.query}` }],
				details: { host, maxResults },
			});

			const { data, endpoint } = await postOllamaApi(host, "web_search", { query: params.query, max_results: maxResults }, signal);
			if (signal?.aborted) throw new Error("Search cancelled");

			const details: ToolDetails = { host, endpoint, results: coerceSearchResults(data), raw: data };
			const text = await truncateForTool(formatSearchResponse(data), details);
			return { content: [{ type: "text", text }], details };
		},
	});

	pi.registerTool({
		name: "web_fetch",
		label: "Ollama Web Fetch",
		description:
			"Fetch and extract readable text from a web page URL using the local Ollama web_fetch API. Defaults to http://127.0.0.1:11434; override with PI_OLLAMA_HOST or OLLAMA_HOST.",
		promptSnippet: "Fetch a URL's readable page content with the local Ollama web_fetch API.",
		promptGuidelines: [
			"Use web_fetch when the user provides a URL or when web_search returns a result that needs full-page content.",
			"Prefer agent_browser over web_fetch for public JS-rendered, stateful, interactive, or visual verification tasks that do not require login.",
			"When using web_fetch, cite the fetched URL if the fetched content informs the answer.",
		],
		parameters: Type.Object({
			url: Type.String({ description: "URL to fetch and extract content from." }),
		}),
		async execute(_toolCallId, params, signal, onUpdate) {
			const host = getOllamaHost();

			onUpdate?.({
				content: [{ type: "text", text: `Fetching with Ollama: ${params.url}` }],
				details: { host },
			});

			const { data, endpoint } = await postOllamaApi(host, "web_fetch", { url: params.url }, signal);
			if (signal?.aborted) throw new Error("Fetch cancelled");

			const details: ToolDetails = { host, endpoint, document: coerceFetchResult(data), raw: data };
			const text = await truncateForTool(formatFetchResponse(data), details);
			return { content: [{ type: "text", text }], details };
		},
	});
}
