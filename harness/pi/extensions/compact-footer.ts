import type {
    ExtensionAPI,
    ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

type FooterData = {
    getExtensionStatuses(): ReadonlyMap<string, string>;
    onBranchChange?(callback: () => void): () => void;
};

function formatTokens(count: number): string {
    if (!Number.isFinite(count)) return "?";
    if (count < 1_000) return String(Math.round(count));
    if (count < 10_000) return `${(count / 1_000).toFixed(1)}k`;
    if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
    return `${(count / 1_000_000).toFixed(1)}M`;
}

const ANSI_PATTERN =
    /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[a-zA-Z\d]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

function sanitizeStatus(text: string): string {
    return text
        .replace(ANSI_PATTERN, "")
        .replace(/[\r\n\t]/g, " ")
        .replace(/ +/g, " ")
        .trim();
}

function normalizeStatus(key: string, text: string): string {
    let value = sanitizeStatus(text);
    if (key === "mcp" || value.startsWith("MCP:")) {
        return value
            .replace(/^MCP:\s*/, "MCP ")
            .replace(/\s+servers?\b/, "")
            .replace(/\s*[○●]$/, "");
    }
    return value;
}

function statusOrder([key, text]: [string, string]): number {
    if (key === "mcp" || text.startsWith("MCP")) return 0;
    if (key === "wiki" || text.includes("📚")) return 1;
    if (key === "whimsy" || text.includes("⏱")) return 99;
    return 50;
}

function contextText(ctx: ExtensionContext): {
    text: string;
    percent: number | null;
} {
    const usage = ctx.getContextUsage();
    const percent = usage?.percent ?? null;
    const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
    const pct = percent === null ? "?" : percent.toFixed(1);
    return {
        text: `ctx ${pct}%/${formatTokens(contextWindow)} (auto)`,
        percent,
    };
}

function colorContext(
    theme: ExtensionContext["ui"]["theme"],
    text: string,
    percent: number | null,
): string {
    if (percent === null) return theme.fg("muted", text);
    if (percent > 60) return theme.fg("error", text);
    if (percent >= 40) return theme.fg("warning", text);
    return theme.fg("dim", text);
}

export default function compactFooter(pi: ExtensionAPI): void {
    function install(ctx: ExtensionContext) {
        if (!ctx.hasUI) return;
        ctx.ui.setFooter((tui, theme, footerData: FooterData) => {
            const unsubscribe = footerData.onBranchChange?.(() =>
                tui.requestRender(),
            );

            return {
                dispose() {
                    unsubscribe?.();
                },
                invalidate() {},
                render(width: number): string[] {
                    const usage = contextText(ctx);
                    const statuses = Array.from(
                        footerData.getExtensionStatuses().entries(),
                    ).map(
                        ([key, text]) =>
                            [key, normalizeStatus(key, text)] as [
                                string,
                                string,
                            ],
                    )
                        .filter(([, text]) => text.length > 0)
                        .sort(
                            (a, b) =>
                                statusOrder(a) - statusOrder(b) ||
                                a[0].localeCompare(b[0]),
                        )
                        .map(([, text]) => theme.fg("dim", text))
                        .filter(Boolean);

                    const left = [
                        colorContext(theme, usage.text, usage.percent),
                        ...statuses,
                    ].join(theme.fg("dim", " · "));
                    const model = ctx.model;
                    const thinking = model?.reasoning
                        ? ` · ${pi.getThinkingLevel()}`
                        : "";
                    const right = theme.fg(
                        "dim",
                        model
                            ? `${model.provider}/${model.id}${thinking}`
                            : "no-model",
                    );
                    const leftWidth = visibleWidth(left);
                    const rightWidth = visibleWidth(right);

                    if (leftWidth + 2 + rightWidth <= width) {
                        return [
                            left +
                                " ".repeat(width - leftWidth - rightWidth) +
                                right,
                        ];
                    }

                    const availableLeft = Math.max(1, width - rightWidth - 2);
                    if (availableLeft > 10) {
                        const compactLeft = truncateToWidth(
                            left,
                            availableLeft,
                            theme.fg("dim", "…"),
                        );
                        const padding = " ".repeat(
                            Math.max(
                                1,
                                width - visibleWidth(compactLeft) - rightWidth,
                            ),
                        );
                        return [compactLeft + padding + right];
                    }

                    return [truncateToWidth(left, width, theme.fg("dim", "…"))];
                },
            };
        });
    }

    pi.on("session_start", async (_event, ctx) => {
        install(ctx);
    });

    pi.on("model_select", async (_event, ctx) => {
        install(ctx);
    });

    pi.on("thinking_level_select", async (_event, ctx) => {
        install(ctx);
    });

    pi.on("turn_end", async (_event, ctx) => {
        install(ctx);
    });

    pi.on("session_shutdown", async (_event, ctx) => {
        if (ctx.hasUI) ctx.ui.setFooter(undefined);
    });
}
