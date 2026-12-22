// Adapted from earendil-works/pi (packages/coding-agent/examples/extensions/interactive-shell.ts)
// Copyright (c) 2026 Earendil Inc. — MIT License (see LICENSE-earendil)

/**
 * Interactive Shell Commands Extension
 *
 * Usage:
 *   !i vim file.txt
 *   !i git rebase -i HEAD~3
 *
 * Only the explicit `!i` prefix suspends the TUI. Auto-detecting interactive
 * commands was cute until it guessed wrong.
 */

import { spawnSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
    pi.on("user_bash", async (event, ctx) => {
        const match = event.command.match(/^i\s+(.+)/s);
        if (!match) return;

        const command = match[1]!.trim();
        if (!command) return;

        if (ctx.mode !== "tui") {
            return {
                result: {
                    output: "(interactive commands require TUI)",
                    exitCode: 1,
                    cancelled: false,
                    truncated: false,
                },
            };
        }

        const exitCode = await ctx.ui.custom<number | null>((tui, _theme, _kb, done) => {
            tui.stop();
            process.stdout.write("\x1b[2J\x1b[H");

            const result = spawnSync(process.env.SHELL || "/bin/sh", ["-c", command], {
                cwd: ctx.cwd,
                stdio: "inherit",
                env: process.env,
            });

            tui.start();
            tui.requestRender(true);
            done(result.status);

            return { render: () => [], invalidate: () => {} };
        });

        return {
            result: {
                output:
                    exitCode === 0
                        ? "(interactive command completed successfully)"
                        : `(interactive command exited with code ${exitCode})`,
                exitCode: exitCode ?? 1,
                cancelled: false,
                truncated: false,
            },
        };
    });
}
