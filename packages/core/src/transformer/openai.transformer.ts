import type { LLMProvider, UnifiedChatRequest } from "@/types/llm";
import type { Transformer } from "@/types/transformer";
import { getThinkLevel } from "@/utils/thinking";
import { sniffEndpointKind } from "./defaultthinking.transformer";

type ChatRequest = UnifiedChatRequest & { reasoning_effort?: string };

export class OpenAITransformer implements Transformer {
  name = "OpenAI";
  endPoint = "/v1/chat/completions";

  async transformRequestIn(request: ChatRequest, provider?: LLMProvider): Promise<ChatRequest> {
    if (request.reasoning === undefined || sniffEndpointKind(provider?.baseUrl) !== "chat") return request;

    // OpenAI also serves as an endpoint marker in chains such as [OpenAI, amd].
    // Leave the unified intent intact for a subsequent request adapter.
    const chain = provider?.transformer;
    const adapters = [...(chain?.use ?? []), ...(chain?.[request.model]?.use ?? [])];
    const last = adapters.filter(t => t.transformRequestIn).at(-1);
    if (last && last !== this) return request;

    const { reasoning, ...chat } = request;
    if (!reasoning || chat.reasoning_effort != null) return chat;

    let effort = reasoning.effort;
    if (reasoning.enabled === false) effort = "none";
    else if (!effort && typeof reasoning.max_tokens === "number") effort = getThinkLevel(reasoning.max_tokens);
    else if (!effort && reasoning.enabled) effort = "medium";

    if (effort) chat.reasoning_effort = effort === "max" ? "xhigh" : effort;
    return chat;
  }
}
