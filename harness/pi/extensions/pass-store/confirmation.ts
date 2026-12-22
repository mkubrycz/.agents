interface ConfirmationContext {
	hasUI: boolean;
	ui: {
		confirm(title: string, body: string): Promise<boolean>;
	};
}

export async function maybeConfirm(
	ctx: ConfirmationContext,
	title: string,
	body: string,
	envBypassName?: string,
	environment: NodeJS.ProcessEnv = process.env,
) {
	if (envBypassName && environment[envBypassName] === "1") return;
	if (!ctx.hasUI) throw new Error(`${title} requires confirmation, but UI is not available.`);
	if (!(await ctx.ui.confirm(title, body))) throw new Error("Cancelled by user.");
}
