import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import gitStatusExtension, { countUnstagedFiles } from "../git-status.ts";

test("countUnstagedFiles preserves leading spaces on porcelain lines", () => {
	assert.equal(countUnstagedFiles(""), 0);
	assert.equal(countUnstagedFiles(" M README.md\n"), 1);
	assert.equal(countUnstagedFiles(" D AGENTS.md\n"), 1);
	assert.equal(countUnstagedFiles("?? extra.md\n"), 1);
	assert.equal(countUnstagedFiles("M  README.md\n"), 0);
	assert.equal(countUnstagedFiles("MM README.md\n"), 1);
	assert.equal(countUnstagedFiles(" M README.md\nM  staged.md\n?? untracked.md\n"), 2);
});

test("git-status widget reports a single unstaged edit as unstaged", async () => {
	const handlers: Record<string, (event: unknown, ctx: ExtensionContext) => Promise<unknown>> = {};
	const widgets: Array<string[] | undefined> = [];
	let statusStdout = "";

	const pi = {
		on(event: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) {
			handlers[event] = handler;
		},
		async exec(_cmd: string, args: string[]) {
			if (args[0] === "branch") return { code: 0, stdout: "main\n" };
			if (args[0] === "status") return { code: 0, stdout: statusStdout };
			return { code: 1, stdout: "" };
		},
	} as unknown as ExtensionAPI;

	gitStatusExtension(pi);

	const ctx = {
		cwd: process.cwd(),
		hasUI: true,
		ui: {
			theme: { fg: (_key: string, value: string) => value },
			setWidget: (_id: string, lines: string[] | undefined) => {
				widgets.push(lines);
			},
		},
	} as unknown as ExtensionContext;

	for (const [raw, expected] of [
		[" M README.md\n", "1 unstaged"],
		[" D AGENTS.md\n", "1 unstaged"],
		["?? extra.md\n", "1 unstaged"],
		["M  README.md\n", "clean"],
		["", "clean"],
	] as const) {
		statusStdout = raw;
		await handlers.tool_execution_end({}, ctx);
		const line = widgets.at(-1)?.[0] ?? "";
		assert.match(line, new RegExp(`${expected}$`), `expected ${expected} for ${JSON.stringify(raw)}, got ${line}`);
	}
});
