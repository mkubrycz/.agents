/**
 * Pass Password Store extension for Pi.
 *
 * Wraps https://www.passwordstore.org/ (`pass`) with narrow tools:
 * - pass_list: list entries without revealing secret values
 * - pass_get: inspect/read an entry, redacted by default and confirmed before reveal
 * - pass_insert: create/update an entry
 * - pass_generate: generate a password with pass without returning it to the model
 * - pass_use_for_command: inject pass entries into env vars for one shell command, then redact output
 */

import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { Type, StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateHead,
	truncateTail,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { maybeConfirm } from "./confirmation.ts";

const PASS_BIN = process.env.PI_PASS_BIN || "pass";
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
const MAX_COMMAND_TIMEOUT_MS = 10 * 60_000;
const MAX_CAPTURE_BYTES = 10 * 1024 * 1024;

const RevealMode = StringEnum(["redacted", "reveal"] as const);
const EntrySelector = StringEnum(["first-line", "full", "field"] as const);

const EntrySecretSpec = Type.Object({
	entry: Type.String({ description: "pass entry name, e.g. github/token" }),
	env: Type.String({ description: "Environment variable to expose this entry as, e.g. GITHUB_TOKEN" }),
	selector: Type.Optional(EntrySelector, {
		description: "Which part of the pass entry to use. Defaults to first-line.",
	}),
	field: Type.Optional(Type.String({ description: "Metadata field name when selector is field, e.g. username" })),
});

interface ExecResult {
	stdout: string;
	stderr: string;
	code: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
}

interface SelectedSecret {
	entry: string;
	env?: string;
	selector: string;
	field?: string;
	value: string;
	description: string;
}

interface RedactionCandidate {
	value: string;
	label: string;
}

function validateEntryName(entry: string, label = "entry") {
	if (typeof entry !== "string" || entry.trim() !== entry || entry.length === 0) {
		throw new Error(`Invalid ${label}: must be a non-empty string with no leading/trailing whitespace.`);
	}
	if (entry.length > 256) throw new Error(`Invalid ${label}: too long.`);
	if (entry.startsWith("/") || entry.includes("..") || entry.includes("~")) {
		throw new Error(`Invalid ${label}: absolute paths, '..', and '~' are not allowed.`);
	}
	if (/[\\\0\r\n]/.test(entry)) throw new Error(`Invalid ${label}: backslashes/control characters are not allowed.`);
	if (!/^[A-Za-z0-9][A-Za-z0-9._@:+/-]*$/.test(entry)) {
		throw new Error(
			`Invalid ${label}: use only letters, numbers, slash, dot, underscore, dash, @, colon, and plus. Spaces are intentionally blocked.`,
		);
	}
}

function validateEnvName(name: string) {
	if (!/^[A-Z_][A-Z0-9_]{0,127}$/.test(name)) {
		throw new Error(`Invalid env var '${name}': use shell-style uppercase names like API_TOKEN.`);
	}
}

function normalizeTimeout(timeoutMs: number | undefined, fallback: number) {
	if (timeoutMs === undefined) return fallback;
	if (!Number.isFinite(timeoutMs) || timeoutMs < 1_000) throw new Error("timeoutMs must be at least 1000.");
	return Math.min(Math.floor(timeoutMs), MAX_COMMAND_TIMEOUT_MS);
}

function stripAnsi(s: string) {
	return s.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "");
}

function normalizePassOutput(stdout: string) {
	return stripAnsi(stdout).replace(/\r\n/g, "\n").replace(/\n$/, "");
}

async function runProcess(
	command: string,
	args: string[],
	options: {
		cwd?: string;
		env?: NodeJS.ProcessEnv;
		input?: string;
		timeoutMs?: number;
		signal?: AbortSignal;
		maxCaptureBytes?: number;
	} = {},
): Promise<ExecResult> {
	const timeoutMs = normalizeTimeout(options.timeoutMs, DEFAULT_TIMEOUT_MS);
	const maxCaptureBytes = options.maxCaptureBytes ?? MAX_CAPTURE_BYTES;

	return await new Promise<ExecResult>((resolve, reject) => {
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: { ...process.env, NO_COLOR: "1", TERM: "dumb", ...(options.env ?? {}) },
			stdio: ["pipe", "pipe", "pipe"],
		});

		let stdout = Buffer.alloc(0);
		let stderr = Buffer.alloc(0);
		let timedOut = false;
		let settled = false;

		const cleanup = () => {
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
		};

		const kill = () => {
			if (!child.killed) child.kill("SIGTERM");
			setTimeout(() => {
				if (!child.killed) child.kill("SIGKILL");
			}, 2_000).unref?.();
		};

		const onAbort = () => {
			timedOut = false;
			kill();
		};

		const timer = setTimeout(() => {
			timedOut = true;
			kill();
		}, timeoutMs);
		timer.unref?.();

		options.signal?.addEventListener("abort", onAbort, { once: true });

		child.on("error", (err) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err);
		});

		child.stdout?.on("data", (chunk: Buffer) => {
			if (stdout.length < maxCaptureBytes) {
				stdout = Buffer.concat([stdout, chunk]).subarray(0, maxCaptureBytes);
			}
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderr.length < maxCaptureBytes) {
				stderr = Buffer.concat([stderr, chunk]).subarray(0, maxCaptureBytes);
			}
		});

		child.on("close", (code, signal) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve({
				stdout: stdout.toString("utf8"),
				stderr: stderr.toString("utf8"),
				code,
				signal,
				timedOut,
			});
		});

		if (options.input !== undefined) {
			child.stdin?.write(options.input);
		}
		child.stdin?.end();
	});
}

async function runPass(args: string[], options: { input?: string; signal?: AbortSignal; timeoutMs?: number } = {}) {
	const result = await runProcess(PASS_BIN, args, {
		input: options.input,
		signal: options.signal,
		timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
	});

	if (result.timedOut) throw new Error(`pass ${args[0] ?? ""} timed out. Is GPG/pinentry waiting?`);
	if (result.code !== 0) {
		const stderr = stripAnsi(result.stderr).trim();
		throw new Error(stderr || `pass ${args[0] ?? ""} failed with exit code ${result.code ?? "signal " + result.signal}`);
	}

	return normalizePassOutput(result.stdout);
}

function selectSecret(content: string, spec: { entry: string; selector?: string; field?: string; env?: string }): SelectedSecret {
	const selector = spec.selector ?? "first-line";
	const lines = content.split("\n");

	if (selector === "first-line") {
		return {
			entry: spec.entry,
			env: spec.env,
			selector,
			value: lines[0] ?? "",
			description: "first line",
		};
	}

	if (selector === "full") {
		return {
			entry: spec.entry,
			env: spec.env,
			selector,
			value: content,
			description: "full entry",
		};
	}

	if (selector === "field") {
		if (!spec.field) throw new Error(`field is required when selector is 'field' for ${spec.entry}.`);
		const wanted = spec.field.toLowerCase();
		for (const line of lines.slice(1)) {
			const match = line.match(/^([^:\n]+):\s*(.*)$/);
			if (match && match[1].trim().toLowerCase() === wanted) {
				return {
					entry: spec.entry,
					env: spec.env,
					selector,
					field: spec.field,
					value: match[2],
					description: `field ${spec.field}`,
				};
			}
		}
		throw new Error(`Field '${spec.field}' not found in pass entry '${spec.entry}'.`);
	}

	throw new Error(`Unknown selector '${selector}'.`);
}

function summarizeEntry(content: string) {
	const lines = content.length === 0 ? [] : content.split("\n");
	const fields = lines
		.slice(1)
		.map((line) => line.match(/^([^:\n]+):\s*(.*)$/)?.[1]?.trim())
		.filter((field): field is string => Boolean(field));
	return {
		lineCount: lines.length,
		fields,
	};
}

function buildRedactor(secrets: RedactionCandidate[]) {
	const candidates = new Map<string, string>();
	for (const secret of secrets) {
		const pieces = [secret.value, ...secret.value.split("\n")]
			.map((s) => s.trim())
			.filter((s) => s.length >= 4);
		for (const piece of pieces) {
			candidates.set(piece, secret.label);
			try {
				candidates.set(encodeURIComponent(piece), secret.label);
			} catch {
				// ignore non-encodable values
			}
		}
	}

	const ordered = [...candidates.entries()].sort((a, b) => b[0].length - a[0].length);
	return (text: string) => {
		let redacted = text;
		for (const [value, label] of ordered) {
			redacted = redacted.split(value).join(`[REDACTED:${label}]`);
		}
		return redacted;
	};
}

async function writeTempOutput(prefix: string, content: string) {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	const file = join(dir, "output.txt");
	await withFileMutationQueue(file, async () => {
		await writeFile(file, content, "utf8");
	});
	return file;
}

function formatTruncated(text: string, mode: "head" | "tail") {
	const truncation = mode === "head"
		? truncateHead(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES })
		: truncateTail(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });

	let display = truncation.content;
	let notice: string | undefined;
	if (truncation.truncated) {
		notice = `[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(
			truncation.outputBytes,
		)} of ${formatSize(truncation.totalBytes)}).]`;
		display += `\n\n${notice}`;
	}
	return { display, truncation, notice };
}

export default function passStoreExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "pass_list",
		label: "pass list",
		description: `List entries in the pass password store. Does not reveal secret values. Output is truncated to ${DEFAULT_MAX_LINES} lines or ${formatSize(DEFAULT_MAX_BYTES)}.`,
		promptSnippet: "List password-store entries without revealing secret values",
		promptGuidelines: [
			"Use pass_list to discover password-store entry names instead of running pass through bash.",
		],
		parameters: Type.Object({
			prefix: Type.Optional(Type.String({ description: "Optional pass path prefix to list, e.g. github" })),
		}),
		async execute(_toolCallId, params, signal) {
			if (params.prefix) validateEntryName(params.prefix, "prefix");
			const output = await runPass(params.prefix ? ["ls", params.prefix] : ["ls"], { signal });
			const formatted = formatTruncated(output || "(password store is empty)", "head");
			return {
				content: [{ type: "text", text: formatted.display }],
				details: { prefix: params.prefix, truncated: formatted.truncation.truncated },
			};
		},
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("pass_list ")) + theme.fg("muted", args.prefix ?? ""), 0, 0);
		},
		renderResult(result, _options, theme) {
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			const lines = text.split("\n").filter(Boolean).length;
			const truncated = (result.details as any)?.truncated;
			return new Text(theme.fg("success", `✓ ${lines} lines`) + (truncated ? theme.fg("warning", " (truncated)") : ""), 0, 0);
		},
	});

	pi.registerTool({
		name: "pass_get",
		label: "pass get",
		description:
			"Read a pass entry. Defaults to redacted metadata. Set mode='reveal' only when the user explicitly asks to see the secret; reveal requires confirmation unless PI_PASS_ALLOW_REVEAL_WITHOUT_CONFIRM=1.",
		promptSnippet: "Read a password-store entry, redacted by default and confirmed before reveal",
		promptGuidelines: [
			"Use pass_get with mode='redacted' to inspect pass entries without exposing secret values.",
			"Do not use pass_get with mode='reveal' unless the user explicitly asks to see the secret value; prefer pass_use_for_command when a command only needs the secret as input.",
		],
		parameters: Type.Object({
			entry: Type.String({ description: "pass entry name, e.g. github/token" }),
			mode: Type.Optional(RevealMode, { description: "redacted (default) or reveal" }),
			selector: Type.Optional(EntrySelector, { description: "Which part to reveal if mode is reveal. Defaults to first-line." }),
			field: Type.Optional(Type.String({ description: "Field name when selector is field." })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			validateEntryName(params.entry);
			const mode = params.mode ?? "redacted";
			const output = await runPass(["show", params.entry], { signal });

			if (mode !== "reveal") {
				const summary = summarizeEntry(output);
				return {
					content: [
						{
							type: "text",
							text: `Entry '${params.entry}' exists. Secret value redacted. Lines: ${summary.lineCount}; fields: ${summary.fields.length ? summary.fields.join(", ") : "none"}.`,
						},
					],
					details: { entry: params.entry, redacted: true, ...summary },
				};
			}

			const selected = selectSecret(output, params);
			await maybeConfirm(
				ctx,
				"Reveal pass secret?",
				`This will put '${params.entry}' (${selected.description}) into the model-visible conversation and Pi session history. Continue?`,
				"PI_PASS_ALLOW_REVEAL_WITHOUT_CONFIRM",
			);

			return {
				content: [{ type: "text", text: selected.value }],
				details: {
					entry: params.entry,
					selector: selected.selector,
					field: selected.field,
					revealed: true,
					chars: selected.value.length,
				},
			};
		},
		renderCall(args, theme) {
			const mode = args.mode ?? "redacted";
			return new Text(
				theme.fg("toolTitle", theme.bold("pass_get ")) +
					theme.fg("accent", args.entry ?? "") +
					theme.fg(mode === "reveal" ? "warning" : "muted", ` ${mode}`),
				0,
				0,
			);
		},
		renderResult(result, _options, theme) {
			const details = result.details as any;
			if (details?.revealed) return new Text(theme.fg("warning", `⚠ revealed ${details.chars} chars into session`), 0, 0);
			return new Text(theme.fg("success", "✓ redacted"), 0, 0);
		},
	});

	pi.registerTool({
		name: "pass_insert",
		label: "pass insert",
		description:
			"Create or update a pass entry. Prefer omitting secret and letting the user type it via UI for human-provided secrets. If secret is provided as a tool argument, it will be stored in Pi session tool-call history. Requires confirmation unless PI_PASS_ALLOW_WRITE_WITHOUT_CONFIRM=1.",
		promptSnippet: "Create or update a password-store entry",
		promptGuidelines: [
			"Use pass_insert to write generated or user-provided secrets to pass. Warn the user that secrets supplied as tool arguments are stored in Pi session history.",
		],
		parameters: Type.Object({
			entry: Type.String({ description: "pass entry name to create/update" }),
			secret: Type.Optional(Type.String({ description: "Secret content. If omitted, Pi prompts the user via UI." })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			validateEntryName(params.entry);
			let secret = params.secret;

			if (secret === undefined) {
				if (!ctx.hasUI) throw new Error("secret omitted and UI is not available to ask for it.");
				const typed = await ctx.ui.input("Secret for pass entry", `Value for ${params.entry}`);
				if (typed === undefined || typed.length === 0) throw new Error("No secret provided.");
				secret = typed;
			}

			await maybeConfirm(
				ctx,
				"Write pass entry?",
				`Create/update '${params.entry}' in pass. The secret itself will not be returned to the model. Continue?`,
				"PI_PASS_ALLOW_WRITE_WITHOUT_CONFIRM",
			);

			await runPass(["insert", "-m", "-f", params.entry], { input: secret.endsWith("\n") ? secret : `${secret}\n`, signal });
			return {
				content: [{ type: "text", text: `Stored pass entry '${params.entry}'. Secret value not returned.` }],
				details: { entry: params.entry, stored: true },
			};
		},
		renderCall(args, theme) {
			return new Text(
				theme.fg("toolTitle", theme.bold("pass_insert ")) +
					theme.fg("accent", args.entry ?? "") +
					(args.secret !== undefined ? theme.fg("warning", " [secret hidden]") : theme.fg("muted", " [prompt user]")),
				0,
				0,
			);
		},
		renderResult(result, _options, theme) {
			const details = result.details as any;
			return new Text(theme.fg("success", `✓ stored ${details?.entry ?? "entry"}`), 0, 0);
		},
	});

	pi.registerTool({
		name: "pass_generate",
		label: "pass generate",
		description:
			"Generate a password with pass and store it without returning the generated secret. Requires confirmation unless PI_PASS_ALLOW_WRITE_WITHOUT_CONFIRM=1.",
		promptSnippet: "Generate and store a new password-store entry without revealing it",
		promptGuidelines: ["Use pass_generate when the user asks Pi to create a new password/secret in pass."],
		parameters: Type.Object({
			entry: Type.String({ description: "pass entry name to create/update" }),
			length: Type.Optional(Type.Number({ description: "Password length. Defaults to 32." })),
			noSymbols: Type.Optional(Type.Boolean({ description: "Avoid symbols using pass --no-symbols." })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			validateEntryName(params.entry);
			const length = params.length === undefined ? 32 : Math.floor(params.length);
			if (!Number.isFinite(length) || length < 8 || length > 128) throw new Error("length must be between 8 and 128.");

			await maybeConfirm(
				ctx,
				"Generate pass entry?",
				`Generate a ${length}-character password and store it at '${params.entry}'. The generated value will not be returned to the model. Continue?`,
				"PI_PASS_ALLOW_WRITE_WITHOUT_CONFIRM",
			);

			const args = ["generate", "-f"];
			if (params.noSymbols) args.push("--no-symbols");
			args.push(params.entry, String(length));
			await runPass(args, { signal });
			return {
				content: [{ type: "text", text: `Generated and stored pass entry '${params.entry}'. Secret value not returned.` }],
				details: { entry: params.entry, length, generated: true },
			};
		},
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("pass_generate ")) + theme.fg("accent", args.entry ?? ""), 0, 0);
		},
		renderResult(result, _options, theme) {
			const details = result.details as any;
			return new Text(theme.fg("success", `✓ generated ${details?.entry ?? "entry"}`), 0, 0);
		},
	});

	pi.registerTool({
		name: "pass_use_for_command",
		label: "pass env command",
		description: `Retrieve pass entries, expose them as environment variables for one shell command, and return only redacted stdout/stderr. Requires confirmation unless PI_PASS_ALLOW_COMMAND_WITHOUT_CONFIRM=1. Output is truncated to ${DEFAULT_MAX_LINES} lines or ${formatSize(DEFAULT_MAX_BYTES)}. Exact secret values are redacted, but transformed/exfiltrated secrets cannot be reliably detected.`,
		promptSnippet: "Use pass secrets as environment variables for one command without returning secret values",
		promptGuidelines: [
			"Use pass_use_for_command when a task needs a secret from pass to run a command; this avoids revealing the secret value to the model.",
			"Do not use pass_use_for_command to print, upload, transmit, or persist secrets. The command output is redacted for exact secret values, but transformed secrets may still leak.",
			"Never run pass through bash directly; use pass_list, pass_get, pass_insert, pass_generate, or pass_use_for_command instead.",
		],
		parameters: Type.Object({
			secrets: Type.Array(EntrySecretSpec, {
				description: "pass entries to expose as environment variables for the command",
			}),
			command: Type.String({ description: "Shell command to run with the requested environment variables set" }),
			cwd: Type.Optional(Type.String({ description: "Optional working directory. Defaults to Pi cwd." })),
			stdin: Type.Optional(Type.String({ description: "Optional stdin for the command." })),
			timeoutMs: Type.Optional(Type.Number({ description: "Timeout in milliseconds. Default 120000; max 600000." })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (!Array.isArray(params.secrets) || params.secrets.length === 0) throw new Error("At least one secret is required.");
			if (params.secrets.length > 20) throw new Error("Too many secrets requested; max 20.");
			if (params.command.length > 16_000) throw new Error("Command is too long.");
			if (params.cwd && (params.cwd.includes("\0") || params.cwd.includes("\n"))) throw new Error("Invalid cwd.");

			await maybeConfirm(
				ctx,
				"Use pass secrets for command?",
				`Expose ${params.secrets.length} pass entr${params.secrets.length === 1 ? "y" : "ies"} as env vars for:\n\n${params.command}\n\nThe tool will redact exact secret values from output, but cannot prevent intentional network exfiltration.`,
				"PI_PASS_ALLOW_COMMAND_WITHOUT_CONFIRM",
			);

			const env: NodeJS.ProcessEnv = {};
			const selected: SelectedSecret[] = [];
			for (const spec of params.secrets) {
				validateEntryName(spec.entry);
				validateEnvName(spec.env);
				if (env[spec.env] !== undefined) throw new Error(`Duplicate env var '${spec.env}'.`);
				const output = await runPass(["show", spec.entry], { signal });
				const chosen = selectSecret(output, spec);
				env[spec.env] = chosen.value;
				selected.push(chosen);
			}

			const shell = process.env.SHELL || "/bin/sh";
			const commandResult = await runProcess(shell, ["-lc", params.command], {
				cwd: params.cwd || ctx.cwd,
				env,
				input: params.stdin,
				timeoutMs: normalizeTimeout(params.timeoutMs, DEFAULT_COMMAND_TIMEOUT_MS),
				signal,
				maxCaptureBytes: MAX_CAPTURE_BYTES,
			});

			const redactor = buildRedactor(
				selected.map((secret) => ({ value: secret.value, label: secret.env ?? secret.entry })),
			);
			const stdout = redactor(stripAnsi(commandResult.stdout));
			const stderr = redactor(stripAnsi(commandResult.stderr));
			const combined = [
				`exitCode: ${commandResult.code ?? "signal " + commandResult.signal}${commandResult.timedOut ? " (timed out)" : ""}`,
				`env: ${selected.map((s) => `${s.env}<=${s.entry} (${s.description})`).join(", ")}`,
				stdout ? `\nstdout:\n${stdout}` : "\nstdout: (empty)",
				stderr ? `\nstderr:\n${stderr}` : "\nstderr: (empty)",
			].join("\n");

			const formatted = formatTruncated(combined, "tail");
			let fullOutputPath: string | undefined;
			let display = formatted.display;
			if (formatted.truncation.truncated) {
				fullOutputPath = await writeTempOutput("pi-pass-command-", combined);
				display += `\nFull redacted output saved to: ${fullOutputPath}`;
			}

			return {
				content: [{ type: "text", text: display }],
				details: {
					command: params.command,
					cwd: params.cwd || ctx.cwd,
					exitCode: commandResult.code,
					signal: commandResult.signal,
					timedOut: commandResult.timedOut,
					env: selected.map((s) => ({ env: s.env, entry: s.entry, selector: s.selector, field: s.field })),
					truncated: formatted.truncation.truncated,
					fullOutputPath,
				},
			};
		},
		renderCall(args, theme) {
			const envs = Array.isArray(args.secrets) ? args.secrets.map((s: any) => s.env).filter(Boolean).join(",") : "";
			return new Text(
				theme.fg("toolTitle", theme.bold("pass_use_for_command ")) +
					theme.fg("accent", envs) +
					theme.fg("muted", ` ${args.command ?? ""}`),
				0,
				0,
			);
		},
		renderResult(result, _options, theme) {
			const details = result.details as any;
			const code = details?.exitCode;
			const truncated = details?.truncated;
			const color = code === 0 ? "success" : "warning";
			return new Text(
				theme.fg(color, `exit ${code ?? details?.signal ?? "?"}`) +
					(truncated ? theme.fg("warning", " (truncated)") : "") +
					theme.fg("muted", ` with ${details?.env?.length ?? 0} secret env vars`),
				0,
				0,
			);
		},
	});

	pi.registerCommand("pass-status", {
		description: "Check pass CLI availability and password-store status",
		handler: async (_args, ctx) => {
			try {
				const version = await runProcess(PASS_BIN, ["--version"], { timeoutMs: 10_000 });
				const ls = await runProcess(PASS_BIN, ["ls"], { timeoutMs: 10_000 });
				ctx.ui.notify(
					`pass available: ${stripAnsi(version.stdout || version.stderr).split("\n")[0] || PASS_BIN}; store ${ls.code === 0 ? "readable" : "not readable"}`,
					ls.code === 0 ? "info" : "warning",
				);
			} catch (err: any) {
				ctx.ui.notify(`pass unavailable: ${err?.message ?? String(err)}`, "error");
			}
		},
	});
}
