import type { ChatCompletionMessageParam as OpenAIMessage } from "openai/resources/chat/completions";
import type { MessageParam as AnthropicMessage } from "@anthropic-ai/sdk/resources/messages";
import type { ChatCompletionChunk } from "openai/resources/chat/completions";
import type { MessageStreamEvent } from "@anthropic-ai/sdk/resources/messages";
import type { ChatCompletionTool } from "openai/resources/chat/completions";
import type { Tool as AnthropicTool } from "@anthropic-ai/sdk/resources/messages";
import { Transformer } from "./transformer";
import type { ProviderTokenizerConfig } from "./tokenizer";

export interface UrlCitation {
  url: string;
  title: string;
  content: string;
  start_index: number;
  end_index: number;
}
export interface Annotation {
  type: "url_citation";
  url_citation?: UrlCitation;
}

// 内容类型定义
export interface TextContent {
  type: "text";
  text: string;
  cache_control?: {
    type?: string;
  };
}

export interface ImageContent {
  type: "image_url";
  image_url: {
    url: string;
  };
  media_type: string;
}

export type MessageContent = TextContent | ImageContent;

// 统一的消息接口
export interface UnifiedMessage {
  role: "user" | "assistant" | "system" | "tool";
  content: string | null | MessageContent[];
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: {
      name: string;
      arguments: string;
    };
  }>;
  tool_call_id?: string;
  cache_control?: {
    type?: string;
  };
  thinking?: {
    content: string;
    signature?: string;
  };
}

// Kept off the JSON wire when forwarding unified tools to other providers.
export const builtinWebSearch = Symbol("builtinWebSearch");

// 统一的工具定义接口
export interface UnifiedTool {
  [builtinWebSearch]?: true;
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, any>;
      required?: string[];
      additionalProperties?: boolean;
      $schema?: string;
    };
  };
}

// Mirrors the upstream effort vocabulary shared by the Anthropic Messages API
// (`output_config.effort`), the OpenAI Responses API and most Anthropic-
// compatible providers (e.g. GLM): low | medium | high | max.
export type ThinkLevel = "none" | "low" | "medium" | "high" | "max";

// 统一的请求接口
export interface UnifiedChatRequest {
  messages: UnifiedMessage[];
  model: string;
  max_tokens?: number;
  temperature?: number;
  stream?: boolean;
  stream_options?: { include_usage?: boolean; [option: string]: unknown };
  tools?: UnifiedTool[];
  tool_choice?:
    | "auto"
    | "none"
    | "required"
    | string
    | { type: "function"; function: { name: string } };
  reasoning?: {
    // OpenAI-style
    effort?: ThinkLevel;

    // Anthropic-style
    max_tokens?: number;

    enabled?: boolean;
  };
}

// 统一的响应接口
export interface UnifiedChatResponse {
  id: string;
  model: string;
  content: string | null;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: {
      name: string;
      arguments: string;
    };
  }>;
  annotations?: Annotation[];
}

// 流式响应相关类型
export interface StreamChunk {
  id: string;
  object: string;
  created: number;
  model: string;
  choices?: Array<{
    index: number;
    delta: {
      role?: string;
      content?: string;
      thinking?: {
        content?: string;
        signature?: string;
      };
      tool_calls?: Array<{
        id?: string;
        type?: "function";
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
      annotations?: Annotation[];
    };
    finish_reason?: string | null;
  }>;
}

// Anthropic 流式事件类型
export type AnthropicStreamEvent = MessageStreamEvent;

// OpenAI 流式块类型
export type OpenAIStreamChunk = ChatCompletionChunk;

// OpenAI 特定类型
export interface OpenAIChatRequest {
  messages: OpenAIMessage[];
  model: string;
  max_tokens?: number;
  temperature?: number;
  stream?: boolean;
  tools?: ChatCompletionTool[];
  tool_choice?:
    | "auto"
    | "none"
    | { type: "function"; function: { name: string } };
}

// Anthropic 特定类型
export interface AnthropicChatRequest {
  messages: AnthropicMessage[];
  model: string;
  max_tokens: number;
  temperature?: number;
  stream?: boolean;
  system?: string | Array<Record<string, any>>;
  tools?: AnthropicTool[];
  tool_choice?: { type: "auto" } | { type: "tool"; name: string };
}

// 转换选项
export interface ConversionOptions {
  targetProvider: "openai" | "anthropic";
  sourceProvider: "openai" | "anthropic";
}

export interface LLMProvider {
  name: string;
  baseUrl: string;
  apiKey: string;
  models: string[];
  /** Optional token for quota/billing APIs that require separate authentication (e.g. Zhipu web console JWT) */
  quotaToken?: string;
  /**
   * Optional sec_token for the Aliyun Bailian console official quota API
   * (efm-fe 3.5.613 format). When present, the AliyunTokenPlanQuotaAdapter
   * prefers the official bailian-cs.console.aliyun.com gateway and falls
   * back to the legacy cs-data.qianwenai.com endpoint on failure.
   */
  quotaSecToken?: string;
  /** Optional Volcengine account Access Key ID for the Ark Coding Plan usage
   *  OpenAPI (control plane, AK/SK auth only — the inference apiKey cannot query it) */
  quotaAccessKey?: string;
  /** Optional Volcengine account Secret Access Key paired with quotaAccessKey.
   *  Never projected into desktop DTOs, logs, or error messages. */
  quotaSecretKey?: string;
  /** Optional LiteLLM personal access token for the relay GET /user/info
   *  budget API (self-user budget behind a LiteLLM proxy). The inference
   *  apiKey is normally route-restricted by such relays, so this separate
   *  token is required. Never projected into desktop DTOs, logs, or errors. */
  quotaLitellmToken?: string;
  /** Optional quota backend framework for private relays without a fixed
   *  public hostname: 'litellm' | 'newapi' | 'oneapi' (hyphenated aliases
   *  accepted). Selects the matching quota adapter ahead of hostname
   *  detection; unknown values are ignored. When set to 'litellm', the
   *  key-info budget path (GET /key/info with the inference apiKey) is used
   *  and takes precedence over quotaLitellmToken's /user/info path. */
  quotaFramework?: string;
  /** Optional explicit currency code (e.g. 'CNY') for the provider's
   *  quota/budget windows, set from config `quota_currency`. When unset,
   *  adapters report no currency rather than presuming one — the UI decides
   *  how to label an unknown currency. */
  quotaCurrency?: string;
  transformer?: {
    [key: string]: {
      use?: Transformer[];
    };
  } & {
    use?: Transformer[];
  };
  /**
   * How the provider reports input_tokens in usage responses.
   * - 'exclusive' (default): input_tokens is net of cache, total = input + cache_read + cache_creation + output
   * - 'inclusive': input_tokens already includes cache tokens, total = input + output
   */
  cacheMode?: 'exclusive' | 'inclusive';
  enabled?: boolean;
  proxyEnabled?: boolean;
  wakeupEnabled?: boolean;
  wakeupTime?: string;
  wakeupModel?: string;
  /** Set for CCR-managed subscription providers (config `ccr_managed`) so
   *  provider plugins can recognize their managed entries as one of their
   *  managed-provider signals (fixed upstream lock, own auth headers). */
  pluginManaged?: boolean;

}

export type RegisterProviderRequest = LLMProvider;

export interface ModelRoute {
  provider: string;
  model: string;
  fullModel: string;
}

export interface RequestRouteInfo {
  provider: LLMProvider;
  originalModel: string;
  targetModel: string;
}

export interface ConfigProvider {
  name: string;
  api_base_url: string;
  api_key: string;
  models: string[];
  /** Optional token for quota/billing APIs that require separate authentication */
  quota_token?: string;
  /** Optional sec_token for the Aliyun Bailian console official quota API (efm-fe 3.5.613 format) */
  quota_sec_token?: string;
  /** Optional LiteLLM personal access token for the relay GET /user/info budget API */
  quota_litellm_token?: string;
  /** Optional quota backend framework selector (litellm | newapi | oneapi) */
  quota_framework?: string;
  /** Optional explicit currency code (e.g. CNY) for the provider's quota/budget windows */
  quota_currency?: string;
  /** Control-plane credentials for Volcengine Coding Plan quota probes. */
  quotaAccessKey?: string;
  quotaSecretKey?: string;
  transformer: {
    use?: string[] | Array<any>[];
  } & {
    [key: string]: {
      use?: string[] | Array<any>[];
    };
  };
  tokenizer?: ProviderTokenizerConfig;
  /**
   * How the provider reports input_tokens in usage responses.
   * - 'exclusive' (default): input_tokens is net of cache, total = input + cache_read + cache_creation + output
   * - 'inclusive': input_tokens already includes cache tokens, total = input + output
   */
  cache_mode?: 'exclusive' | 'inclusive';
  enabled?: boolean;
  proxy_enabled?: boolean;
  wakeup_enabled?: boolean;
  wakeup_time?: string;
  wakeup_model?: string;

}
