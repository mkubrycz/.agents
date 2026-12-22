import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";

export async function completeModelText(
  ctx: ExtensionCommandContext,
  context: Context,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!ctx.model) throw new Error("No model selected");

  const provider = ctx.modelRegistry.getProvider(ctx.model.provider);
  if (!provider) throw new Error(`Provider not found: ${ctx.model.provider}`);

  const auth = await ctx.modelRegistry.getProviderAuth(ctx.model.provider);
  if (!auth) throw new Error(`No authentication available for ${ctx.model.provider}`);

  const model = auth.auth.baseUrl
    ? { ...ctx.model, baseUrl: auth.auth.baseUrl }
    : ctx.model;
  const response = await provider
    .streamSimple(model, context, {
      apiKey: auth.auth.apiKey,
      headers: auth.auth.headers,
      env: auth.env,
      signal,
      reasoning: ctx.thinkingLevel === "off" ? undefined : ctx.thinkingLevel,
      cacheRetention: "none",
      sessionId: randomUUID(),
    })
    .result();

  return extractModelText(response);
}

export function extractModelText(
  response: Pick<AssistantMessage, "content" | "stopReason" | "errorMessage">,
): string | null {
  if (response.stopReason === "aborted") return null;

  if (response.stopReason === "error") {
    throw new Error(
      `Model request failed (stop reason: error): ${response.errorMessage || "no error message"}`,
    );
  }

  const text = response.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();

  if (!text) {
    const contentTypes = [...new Set(response.content.map((part) => part.type))].join(", ") || "none";
    throw new Error(
      `Model request returned no text (stop reason: ${response.stopReason}; content types: ${contentTypes})`,
    );
  }

  return text;
}
