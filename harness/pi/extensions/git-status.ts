import { homedir } from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const WIDGET_ID = "project-context";

function formatCwd(cwd: string): string {
	const home = homedir();
	if (cwd === home) return "~";
	return cwd.startsWith(`${home}${path.sep}`) ? `~${cwd.slice(home.length)}` : cwd;
}

export function countUnstagedFiles(statusOutput: string): number {
	if (!statusOutput) return 0;
	return statusOutput
		.split(/\r?\n/)
		.filter((line) => line.length >= 2 && (line.startsWith("??") || line[1] !== " "))
		.length;
}

export default function gitStatusExtension(pi: ExtensionAPI): void {
	async function runGit(
		cwd: string,
		args: string[],
		options: { trim?: boolean } = {},
	): Promise<string | undefined> {
		const result = await pi.exec("git", args, { cwd, timeout: 2_000 });
		if (result.code !== 0) return undefined;
		return options.trim === false ? result.stdout : result.stdout.trim();
	}

	async function update(ctx: ExtensionContext): Promise<void> {
		if (!ctx.hasUI) return;

		const location = ctx.ui.theme.fg("dim", formatCwd(ctx.cwd));
		const branch = await runGit(ctx.cwd, ["branch", "--show-current"]);
		const head = branch || (await runGit(ctx.cwd, ["rev-parse", "--short", "HEAD"]));
		if (!head) {
			ctx.ui.setWidget(WIDGET_ID, [location]);
			return;
		}

		const status = await runGit(
			ctx.cwd,
			["status", "--porcelain", "--untracked-files=normal"],
			{ trim: false },
		);
		const dirtyCount = countUnstagedFiles(status ?? "");
		const dirty = dirtyCount === 0 ? "clean" : `${dirtyCount} unstaged`;
		const branchLabel = branch || `detached@${head}`;

		ctx.ui.setWidget(WIDGET_ID, [`${location}  ${branchLabel} ·  ${dirty}`]);
	}

	pi.on("session_start", async (_event, ctx) => update(ctx));
	pi.on("input", async (_event, ctx) => {
		await update(ctx);
		return { action: "continue" };
	});
	pi.on("tool_execution_end", async (_event, ctx) => update(ctx));
	pi.on("session_shutdown", async (_event, ctx) => {
		if (ctx.hasUI) ctx.ui.setWidget(WIDGET_ID, undefined);
	});
}
