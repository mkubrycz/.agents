// Adapted from earendil-works/pi (packages/coding-agent/examples/extensions/handoff.ts)
// Copyright (c) 2026 Earendil Inc. — MIT License (see ../LICENSE-earendil)

/**
 * Handoff extension - transfer context to a new focused session
 *
 * Instead of compacting (which is lossy), handoff extracts what matters
 * for your next task and creates a new session with a generated prompt.
 *
 * Usage:
 *   /handoff now implement this for teams as well
 *   /handoff execute phase one of the plan
 *   /handoff check other places that need this fix
 *
 * The generated prompt appears as a draft in the editor for review/editing.
 */

import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
    BorderedLoader,
    convertToLlm,
    serializeConversation,
} from "@earendil-works/pi-coding-agent";
import { completeModelText } from "./model-response.ts";

const SYSTEM_PROMPT = `Write a handoff message summarising the current conversation so a fresh agent can continue the work.

Include a "suggested skills" section in the message, which suggests skills that the agent should invoke.

Do not duplicate content already captured in other artifacts (specs, plans, ADRs, tickets, commits, diffs). Reference them by path or URL instead.

Redact any sensitive information, such as API keys, passwords, or personally identifiable information.`;

export default function (pi: ExtensionAPI) {
    pi.registerCommand("handoff", {
        description: "Transfer context to a new focused session",
        handler: async (args, ctx) => {
            if (!ctx.hasUI) {
                ctx.ui.notify("handoff requires interactive mode", "error");
                return;
            }

            if (!ctx.model) {
                ctx.ui.notify("No model selected", "error");
                return;
            }

            const goal = args.trim();
            if (!goal) {
                ctx.ui.notify("Usage: /handoff <goal for new thread>", "error");
                return;
            }

            // Gather conversation context from current branch
            const branch = ctx.sessionManager.getBranch();
            const messages = branch
                .filter(
                    (entry): entry is SessionEntry & { type: "message" } =>
                        entry.type === "message",
                )
                .map((entry) => entry.message);

            if (messages.length === 0) {
                ctx.ui.notify("No conversation to hand off", "error");
                return;
            }

            // Convert to LLM format and serialize
            const llmMessages = convertToLlm(messages);
            const conversationText = serializeConversation(llmMessages);
            const currentSessionFile = ctx.sessionManager.getSessionFile();

            // Generate the handoff prompt with loader UI
            let generationError: unknown;
            const result = await ctx.ui.custom<string | null>(
                (tui, theme, _kb, done) => {
                    const loader = new BorderedLoader(
                        tui,
                        theme,
                        `Generating handoff prompt...`,
                    );
                    loader.onAbort = () => done(null);

                    const doGenerate = async () => {
                        const userMessage: Message = {
                            role: "user",
                            content: [
                                {
                                    type: "text",
                                    text: `## Conversation History\n\n${conversationText}\n\n## User's Focus for New Thread\n\n${goal}`,
                                },
                            ],
                            timestamp: Date.now(),
                        };

                        return completeModelText(
                            ctx,
                            {
                                systemPrompt: SYSTEM_PROMPT,
                                messages: [userMessage],
                            },
                            loader.signal,
                        );
                    };

                    doGenerate()
                        .then(done)
                        .catch((error) => {
                            generationError = error;
                            done(null);
                        });

                    return loader;
                },
            );

            if (result == null) {
                if (generationError) {
                    ctx.ui.notify(
                        generationError instanceof Error
                            ? generationError.message
                            : String(generationError),
                        "error",
                    );
                } else {
                    ctx.ui.notify("Cancelled", "info");
                }
                return;
            }

            // Let user edit the generated prompt
            const editedPrompt = await ctx.ui.editor(
                "Edit handoff prompt",
                result,
            );

            if (editedPrompt === undefined) {
                ctx.ui.notify("Cancelled", "info");
                return;
            }

            // Create new session with parent tracking. Use the replacement-session
            // context for post-switch UI work; the original ctx is stale after a
            // successful session replacement.
            const newSessionResult = await ctx.newSession({
                parentSession: currentSessionFile,
                withSession: async (replacementCtx) => {
                    replacementCtx.ui.setEditorText(editedPrompt);
                    replacementCtx.ui.notify(
                        "Handoff ready. Submit when ready.",
                        "info",
                    );
                },
            });

            if (newSessionResult.cancelled) {
                ctx.ui.notify("New session cancelled", "info");
            }
        },
    });
}
