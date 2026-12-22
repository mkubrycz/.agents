import path from "node:path";
import type {
    ExtensionAPI,
    ExtensionContext,
} from "@earendil-works/pi-coding-agent";

const RESET = "\x1b[0m";

const BOLD = "\x1b[1m";

const CORAL: Rgb = [233, 137, 115];
const YELLOW: Rgb = [228, 186, 103];
const GREEN: Rgb = [141, 192, 122];
const TEAL: Rgb = [102, 194, 179];
const LIGHT_BLUE: Rgb = [121, 157, 207];
const PURPLE: Rgb = [157, 134, 195];
const PINK: Rgb = [206, 130, 172];
const PALETTE: Rgb[] = [PINK, PURPLE, LIGHT_BLUE, TEAL, GREEN, YELLOW, CORAL];

type Rgb = [number, number, number];

const TITLE_LINES = [
    "  ██████    ",
    "  ██  ██    ",
    "  ████  ██  ",
    "  ██    ██  ",
];

function mix(a: number, b: number, t: number) {
    return Math.round(a + (b - a) * t);
}

function sampleGradient(position: number) {
    const wrapped = ((position % 1) + 1) % 1;
    const scaled = wrapped * PALETTE.length;
    const index = Math.floor(scaled);
    const nextIndex = (index + 1) % PALETTE.length;
    const t = scaled - index;
    const a = PALETTE[index]!;
    const b = PALETTE[nextIndex]!;
    return [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)] as Rgb;
}

function fg([r, g, b]: Rgb, text: string) {
    return `\x1b[38;2;${r};${g};${b}m${text}${RESET}`;
}

function gradientText(text: string, phase: number) {
    const chars = [...text];
    const span = Math.max(chars.length - 1, 1);
    return chars
        .map((char, index) => {
            if (char === " ") return char;
            return fg(sampleGradient(index / span + phase), char);
        })
        .join("");
}

function center(text: string, width: number) {
    const length = [...text].length;
    if (length >= width) return text;
    return `${" ".repeat(Math.floor((width - length) / 2))}${text}`;
}

function projectName(cwd: string) {
    return path.basename(cwd) || "session";
}

function renderHeader(width: number, phase: number, subtitleText: string) {
    const lines = TITLE_LINES.map((line, row) =>
        gradientText(center(line, width), phase + row * 0.045),
    );
    const subtitle = center(subtitleText, width);

    return [
        "",
        ...lines,
        `${BOLD}${gradientText(subtitle, phase + 0.18)}${RESET}`,
        "",
    ];
}

export default function (pi: ExtensionAPI) {
    let requestRender: (() => void) | undefined;
    let currentModelId = "no model selected";

    function installHeader(ctx: ExtensionContext) {
        ctx.ui.setHeader((tui) => {
            requestRender = () => tui.requestRender();
            return {
                render(width: number) {
                    return renderHeader(
                        width,
                        0,
                        `${currentModelId} · ${projectName(ctx.cwd)}`,
                    );
                },
                invalidate() {
                    tui.requestRender();
                },
            };
        });
    }

    pi.on("session_start", (_event, ctx) => {
        currentModelId = ctx.model?.id ?? "no model selected";
        if (!ctx.hasUI) return;
        installHeader(ctx);
    });

    pi.on("model_select", (event) => {
        currentModelId = event.model.id;
        requestRender?.();
    });

    pi.on("session_shutdown", (_event, ctx) => {
        if (ctx.hasUI) ctx.ui.setHeader(undefined);
    });

    pi.registerCommand("custom-header", {
        description: "Enable the custom gradient session header",
        handler: async (_args, ctx) => {
            installHeader(ctx);
            ctx.ui.notify("Custom header enabled", "info");
        },
    });

    pi.registerCommand("builtin-header", {
        description: "Restore pi's built-in header for this session",
        handler: async (_args, ctx) => {
            ctx.ui.setHeader(undefined);
            ctx.ui.notify("Built-in header restored", "info");
        },
    });
}
