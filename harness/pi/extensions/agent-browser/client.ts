import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const DEFAULT_MAX_OUTPUT_CHARS = 50_000;
const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
const BINARY_CHECK_TIMEOUT_MS = 10_000;

const BIN_ENV = "PI_AGENT_BROWSER_BIN";
const KEEP_SESSION_ENV = "PI_AGENT_BROWSER_KEEP_SESSION";
const PERSIST_STATE_ENV = "PI_AGENT_BROWSER_PERSIST_STATE";
const ALLOWED_DOMAINS_ENV = "PI_AGENT_BROWSER_ALLOWED_DOMAINS";

export interface AgentBrowserEnvelope<T = unknown> {
	success: boolean;
	data: T;
	error: unknown;
	warning?: unknown;
}

export interface AgentBrowserConfig {
	bin: string;
	keepSession: boolean;
	persistState: boolean;
	allowedDomains?: string;
}

export interface AgentBrowserCommandResult<T = unknown> {
	envelope: AgentBrowserEnvelope<T>;
	rawStdout: string;
	rawStderr: string;
	args: string[];
}

export interface BinaryInfo {
	bin: string;
	version: string;
}

export interface ImageAttachment {
	path: string;
	mimeType: string;
	data: string;
}

export interface RunAgentBrowserOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	persistState?: boolean;
	allowedDomains?: string;
}

export function deriveStableSessionId(seed: string): string {
	return `pi-ab-${createHash("sha1").update(seed).digest("hex").slice(0, 16)}`;
}

export function resolveAgentBrowserConfig(pi: ExtensionAPI): AgentBrowserConfig {
	const flagBin = normalizeString(pi.getFlag("agent-browser-bin") as string | undefined);
	const envBin = normalizeString(process.env[BIN_ENV]);
	const flagAllowedDomains = normalizeString(pi.getFlag("agent-browser-allowed-domains") as string | undefined);
	const envAllowedDomains = normalizeString(process.env[ALLOWED_DOMAINS_ENV]);

	return {
		bin: flagBin ?? envBin ?? "agent-browser",
		keepSession:
			parseBoolean(pi.getFlag("agent-browser-keep-session")) ?? parseBoolean(process.env[KEEP_SESSION_ENV]) ?? false,
		persistState:
			parseBoolean(pi.getFlag("agent-browser-persist-state")) ?? parseBoolean(process.env[PERSIST_STATE_ENV]) ?? false,
		allowedDomains: flagAllowedDomains ?? envAllowedDomains,
	};
}

export async function getBinaryInfo(pi: ExtensionAPI, signal?: AbortSignal): Promise<BinaryInfo> {
	const { bin } = resolveAgentBrowserConfig(pi);

	try {
		const result = await pi.exec(bin, ["--version"], {
			signal,
			timeout: BINARY_CHECK_TIMEOUT_MS,
		});

		const version = `${result.stdout ?? ""}`.trim();
		if (result.code !== 0 || !version) {
			throw new Error(formatExecutionFailure(result.code, version, `${result.stderr ?? ""}`.trim()));
		}

		return { bin, version };
	} catch (error) {
		if (isProbablyMissingBinaryError(error)) {
			throw new Error(formatMissingBinaryMessage(bin, error));
		}
		throw new Error(error instanceof Error ? error.message : String(error ?? "agent-browser version check failed"));
	}
}

export async function isBrowserSessionActive(
	pi: ExtensionAPI,
	sessionId: string,
	signal?: AbortSignal,
): Promise<boolean> {
	const { bin } = resolveAgentBrowserConfig(pi);

	try {
		const result = await pi.exec(bin, ["--json", "session", "list"], {
			signal,
			timeout: BINARY_CHECK_TIMEOUT_MS,
		});

		const stdout = `${result.stdout ?? ""}`.trim();
		const stderr = `${result.stderr ?? ""}`.trim();
		if (result.code !== 0) {
			throw new Error(formatExecutionFailure(result.code, stdout, stderr));
		}

		const envelope = tryParseEnvelope<{ sessions?: string[] }>(stdout);
		if (!envelope) {
			throw new Error(
				`agent-browser returned non-JSON output. stdout: ${limitText(stdout || "(empty)")}${stderr ? ` stderr: ${limitText(stderr)}` : ""}`,
			);
		}
		if (!envelope.success) {
			throw new Error(formatEnvelopeError(envelope.error, stderr));
		}

		const sessions = envelope.data?.sessions;
		return Array.isArray(sessions) && sessions.includes(sessionId);
	} catch (error) {
		if (isProbablyMissingBinaryError(error)) {
			throw new Error(formatMissingBinaryMessage(bin, error));
		}
		throw new Error(error instanceof Error ? error.message : String(error ?? "agent-browser session lookup failed"));
	}
}

export async function runAgentBrowser<T = unknown>(
	pi: ExtensionAPI,
	sessionId: string,
	commandArgs: string[],
	options: RunAgentBrowserOptions = {},
): Promise<AgentBrowserCommandResult<T>> {
	const config = resolveAgentBrowserConfig(pi);
	const persistState = options.persistState ?? config.persistState;
	const allowedDomains = normalizeString(options.allowedDomains) ?? config.allowedDomains;
	const args = [
		"--json",
		"--session",
		sessionId,
		"--content-boundaries",
		"--max-output",
		String(DEFAULT_MAX_OUTPUT_CHARS),
	];

	if (persistState) {
		args.push("--session-name", sessionId);
	}
	if (allowedDomains) {
		args.push("--allowed-domains", allowedDomains);
	}
	args.push(...commandArgs);

	let stdout = "";
	let stderr = "";
	let code = 0;

	try {
		const result = await pi.exec(config.bin, args, {
			signal: options.signal,
			timeout: options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
		});
		stdout = `${result.stdout ?? ""}`.trim();
		stderr = `${result.stderr ?? ""}`.trim();
		code = result.code;
	} catch (error) {
		if (isProbablyMissingBinaryError(error)) {
			throw new Error(formatMissingBinaryMessage(config.bin, error));
		}
		throw new Error(error instanceof Error ? error.message : String(error ?? "agent-browser execution failed"));
	}

	const envelope = tryParseEnvelope<T>(stdout);
	if (envelope) {
		if (!envelope.success) {
			throw new Error(formatEnvelopeError(envelope.error, stderr));
		}
		return {
			envelope,
			rawStdout: stdout,
			rawStderr: stderr,
			args,
		};
	}

	if (code !== 0) {
		throw new Error(formatExecutionFailure(code, stdout, stderr));
	}

	throw new Error(
		`agent-browser returned non-JSON output. stdout: ${limitText(stdout || "(empty)")}${stderr ? ` stderr: ${limitText(stderr)}` : ""}`,
	);
}

export async function readImageAttachment(path: string): Promise<ImageAttachment> {
	const bytes = await readFile(path);
	return {
		path,
		mimeType: mimeTypeFromPath(path),
		data: bytes.toString("base64"),
	};
}

function tryParseEnvelope<T>(stdout: string): AgentBrowserEnvelope<T> | undefined {
	if (!stdout) return undefined;
	try {
		return JSON.parse(stdout) as AgentBrowserEnvelope<T>;
	} catch {
		return undefined;
	}
}

function mimeTypeFromPath(path: string): string {
	switch (extname(path).toLowerCase()) {
		case ".jpg":
		case ".jpeg":
			return "image/jpeg";
		case ".webp":
			return "image/webp";
		case ".gif":
			return "image/gif";
		default:
			return "image/png";
	}
}

function formatMissingBinaryMessage(bin: string, error: unknown): string {
	const detail = error instanceof Error ? error.message.trim() : String(error ?? "Unknown error");
	const configured = bin === "agent-browser" ? "" : `Configured binary: ${bin}\n`;
	return [
		`agent-browser CLI is unavailable. ${configured}Install it first:`,
		"  npm install -g agent-browser",
		"  agent-browser install",
		"Then verify with: agent-browser doctor",
		`You can also point pi at a custom binary via ${BIN_ENV} or --agent-browser-bin.`,
		detail ? `Details: ${detail}` : "",
	]
		.filter(Boolean)
		.join("\n");
}

function formatEnvelopeError(error: unknown, stderr: string): string {
	const detail = formatUnknown(error);
	if (stderr && stderr !== detail) {
		return `${detail}\n${stderr}`.trim();
	}
	return detail;
}

function formatExecutionFailure(code: number, stdout: string, stderr: string): string {
	const parts = [`agent-browser failed with exit code ${code}.`];
	if (stdout) parts.push(`stdout: ${limitText(stdout)}`);
	if (stderr) parts.push(`stderr: ${limitText(stderr)}`);
	return parts.join("\n");
}

function formatUnknown(value: unknown): string {
	if (value == null) return "agent-browser reported an unknown error.";
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value, null, 2);
	} catch {
		return String(value);
	}
}

function normalizeString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function parseBoolean(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	if (["1", "true", "yes", "on"].includes(normalized)) return true;
	if (["0", "false", "no", "off"].includes(normalized)) return false;
	return undefined;
}

function limitText(value: string, max = 600): string {
	if (value.length <= max) return value;
	return `${value.slice(0, max)}…`;
}

function isProbablyMissingBinaryError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const text = error.message.toLowerCase();
	return text.includes("enoent") || text.includes("not found") || text.includes("spawn") || text.includes("executable");
}
