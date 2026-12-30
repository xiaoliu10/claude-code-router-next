---
sidebar_position: 4
---

# Transformers

Transformers are the core mechanism for adapting API differences between LLM providers. They convert requests and responses between different formats, handle authentication, and manage provider-specific features.

## Understanding Transformers

### What is a Transformer?

A transformer is a plugin that:
- **Transforms requests** from the unified format to provider-specific format
- **Transforms responses** from provider format back to unified format
- **Handles authentication** for provider APIs
- **Modifies requests** to add or adjust parameters

### Data Flow

```
┌─────────────────┐
│ Incoming Request│ (Anthropic format from Claude Code)
└────────┬────────┘
         │
         ▼
┌─────────────────────────────────┐
│  transformRequestOut            │ ← Parse incoming request to unified format
└────────┬────────────────────────┘
         │
         ▼
┌─────────────────────────────────┐
│  UnifiedChatRequest             │
└────────┬────────────────────────┘
         │
         ▼
┌─────────────────────────────────┐
│  transformRequestIn (optional)  │ ← Modify unified request before sending
└────────┬────────────────────────┘
         │
         ▼
┌─────────────────────────────────┐
│  Provider API Call              │
└────────┬────────────────────────┘
         │
         ▼
┌─────────────────────────────────┐
│  transformResponseIn (optional) │ ← Convert provider response to unified format
└────────┬────────────────────────┘
         │
         ▼
┌─────────────────────────────────┐
│  transformResponseOut (optional)│ ← Convert unified response to Anthropic format
└────────┬────────────────────────┘
         │
         ▼
┌─────────────────┐
│ Outgoing Response│ (Anthropic format to Claude Code)
└─────────────────┘
```

### Transformer Interface

All transformers implement the following interface:

```typescript
interface Transformer {
  // Convert unified request to provider-specific format
  transformRequestIn?: (
    request: UnifiedChatRequest,
    provider: LLMProvider,
    context: TransformerContext
  ) => Promise<Record<string, any>>;

  // Convert provider request to unified format
  transformRequestOut?: (
    request: any,
    context: TransformerContext
  ) => Promise<UnifiedChatRequest>;

  // Convert provider response to unified format
  transformResponseIn?: (
    response: Response,
    context?: TransformerContext
  ) => Promise<Response>;

  // Convert unified response to provider format
  transformResponseOut?: (
    response: Response,
    context: TransformerContext
  ) => Promise<Response>;

  // Custom endpoint path (optional)
  endPoint?: string;

  // Transformer name (for custom transformers)
  name?: string;

  // Custom authentication handler (optional)
  auth?: (
    request: any,
    provider: LLMProvider,
    context: TransformerContext
  ) => Promise<any>;

  // Logger instance (auto-injected)
  logger?: any;
}
```

### Key Types

#### UnifiedChatRequest

```typescript
interface UnifiedChatRequest {
  messages: UnifiedMessage[];
  model: string;
  max_tokens?: number;
  temperature?: number;
  stream?: boolean;
  tools?: UnifiedTool[];
  tool_choice?: any;
  reasoning?: {
    effort?: ThinkLevel;  // "none" | "low" | "medium" | "high"
    max_tokens?: number;
    enabled?: boolean;
  };
}
```

#### UnifiedMessage

```typescript
interface UnifiedMessage {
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
  thinking?: {
    content: string;
    signature?: string;
  };
}
```

## Built-in Transformers

### anthropic

Transforms requests to be compatible with Anthropic-style APIs:

```json
{
  "transformers": [
    {
      "name": "anthropic",
      "providers": ["deepseek", "groq"]
    }
  ]
}
```

**Features:**
- Converts Anthropic message format to/from OpenAI format
- Handles tool calls and tool results
- Supports thinking/reasoning content blocks
- Manages streaming responses

### OpenAI

Use `OpenAI` as the final request transformer for Chat Completions. It maps unified `reasoning` to `reasoning_effort` and removes the nested object. An explicit Chat effort takes precedence. Disabled thinking maps to `none`, a bare enabled switch to `medium`, and CCR's `max` to `xhigh`. Supported tiers vary by model. A later reasoning-aware adapter such as `amd` takes over the mapping; other request transformers (e.g. `maxtoken`, `sampling`) receive the already-normalized body. On `/v1/chat/completions` a single-entry `["OpenAI"]` provider stays in passthrough mode, so native Chat bodies are forwarded verbatim.

### openai-responses

Targets the OpenAI Responses API (`/v1/responses`). Besides converting messages, tools and tool results into Responses `input` items, it maps Chat-style fields that the Responses API rejects **only when the provider target is official OpenAI Responses** — exact host `api.openai.com` over `https` (default port, no URL credentials) with path `/v1/responses`. Every other upstream (Codex `chatgpt.com`, Grok, third-party relays, lookalike hosts such as `api.openai.com.evil.example`, plain-http URLs) keeps the previous `openai-responses` behaviour unchanged.

On the official target:

- Top-level `reasoning_effort` is folded into `reasoning.effort` and removed from the top level. A non-blank string is trimmed and otherwise forwarded verbatim (including `none`); blank or non-string values are treated as missing.
  - Explicit `reasoning` object: a non-blank string `effort` wins, otherwise it falls back to `reasoning_effort`; `summary` is kept (default `auto`). `reasoning.enabled: false` always maps to `effort: "none"` and is never re-enabled by `reasoning_effort`. The outbound `reasoning` object contains only Responses fields (`effort`/`summary`), never `enabled`.
  - No `reasoning` object but a valid `reasoning_effort`: emits `reasoning: { effort }`. If both are absent, no `reasoning` is invented.
- Output budget: the first valid (finite number > 0) among native `max_output_tokens`, `max_completion_tokens`, then `max_tokens` becomes `max_output_tokens`. An invalid native value (NaN/0/negative/non-number) never shadows a valid Chat cap. Both Chat keys are always removed on this target so `max_tokens` is no longer silently dropped and `max_completion_tokens` no longer leaks.

Use this transformer with an official Responses endpoint (`https://api.openai.com/v1/responses`) for models such as `gpt-6.3-astra`, which refuse function tools on Chat Completions even with no `reasoning_effort` supplied ("function tools conflict with the default 'reasoning_effort' in Chat Completions"). The caller's request is only read, so later fallback attempts to Chat providers still see `reasoning_effort` and `max_completion_tokens`.

> **Native `/v1/responses` inbound limitation (pre-existing on main, not changed by this mapping):** for `/v1/responses` requests CCR runs `normalizeResponsesBody` before provider transformers and may bypass transformers when the provider lists only `openai-responses`. That pre-existing pipeline drops native `summary` and moves `instructions` to a top-level `system` string (which the transformer does not convert into Responses `instructions` when it does run); on the single-transformer bypass path (or string `input`) it can also forward normalized Chat-style fields instead of native Responses `input`. Fix that separately in `routes.ts`; Chat (`/v1/chat/completions`) and Anthropic Messages (`/v1/messages`) clients do not go through it.

### amd

Specialized transformer for AMD Radeon Cloud's OpenAI-compatible chat completions endpoint:

```json
{
  "transformer": {
    "use": ["OpenAI", "amd"]
  }
}
```

**Features:**
- Removes `reasoning.enabled`, `thinking`, and `enable_thinking`, which AMD rejects with HTTP 400. AMD requires `reasoning_effort` or `reasoning.effort`; this transformer normalizes effort into `reasoning_effort` and removes the unified `reasoning` object.
- Maps effort using the resolved request model (case-insensitive family matching), including when a fallback selects another model:

  | Model family | `low` / `medium` / `high` | `xhigh` | `max` |
  | --- | --- | --- | --- |
  | GLM | Unchanged | `high` | `high` |
  | Qwen | Unchanged (`high` → `xhigh`) | `xhigh` | `xhigh` |
  | DeepSeek | Unchanged | Unchanged | Unchanged |
  | Other / unknown | Unchanged | `high` | `high` |

- Maps `minimal` to `low` on non-DeepSeek models (DeepSeek keeps its native `minimal`) and unknown private effort strings to `medium`. `none` is sent as `reasoning_effort: "none"` only for models that document it (AMD DeepSeek and Qwen3.8-Flash-Next); other models omit the effort field, and omitting it does not guarantee that the upstream model disables thinking.
- Honors disable intent: `reasoning.enabled: false`, and — when the unified `reasoning` object carries no intent — the `enable_thinking: false` / `thinking: {"type": "disabled"}` spellings, mapped to the model's disable tier where one is documented.
- Converts AMD response `message.reasoning` / `delta.reasoning` into `thinking.content`, including object-shaped reasoning with string `content`. Existing thinking and `reasoning_content` are preserved; string `reasoning_content` is copied as a fallback when no thinking is present.
- Supports JSON and SSE responses, all choices, fragmented UTF-8/data lines, comments, event boundaries, usage-only chunks, errors, and cancellation. Streaming object reasoning keeps its original metadata and copies only text to `thinking.content`, so an AMD signature cannot prematurely close an Anthropic thinking block.

For Claude Code's `/v1/messages` requests, provider response transformers run first in reverse `use` order. The endpoint `AnthropicTransformer` then converts the OpenAI-shaped response to Anthropic format, reading `message.thinking.content` or `delta.thinking`. The `amd` transformer converts AMD response reasoning into those fields. Adding `Anthropic` to the provider chain does not repeat this response conversion; `amd` leaves existing thinking and already-Anthropic payloads unchanged.

Place `amd` after any request transformer that adds thinking parameters, so those rejected fields are removed before the request reaches AMD. The table describes this adapter's mapping policy, not every model's accepted enum: AMD currently documents Qwen3.8-27B as accepting `low` / `medium` / `xhigh` and rejecting `high`, so this adapter remaps Qwen `high` to `xhigh` instead of passing it through and triggering a 400.

### deepseek

Specialized transformer for DeepSeek API:

```json
{
  "transformers": [
    {
      "name": "deepseek",
      "providers": ["deepseek"]
    }
  ]
}
```

**Features:**
- DeepSeek-specific reasoning format
- Handles `reasoning_content` in responses
- Supports thinking budget tokens

### gemini

Transformer for Google Gemini API:

```json
{
  "transformers": [
    {
      "name": "gemini",
      "providers": ["gemini"]
    }
  ]
}
```

### maxtoken

Limits max_tokens in requests:

```json
{
  "transformers": [
    {
      "name": "maxtoken",
      "options": {
        "max_tokens": 8192
      },
      "models": ["deepseek,deepseek-chat"]
    }
  ]
}
```

### customparams

Injects custom parameters into requests:

```json
{
  "transformers": [
    {
      "name": "customparams",
      "options": {
        "include_reasoning": true,
        "custom_header": "value"
      }
    }
  ]
}
```

## Creating Custom Transformers

### Simple Transformer: Modifying Requests

The simplest transformers just modify the request before it's sent to the provider.

**Example: Add a custom header to all requests**

```javascript
// custom-header-transformer.js
module.exports = class CustomHeaderTransformer {
  name = 'custom-header';

  constructor(options) {
    this.headerName = options?.headerName || 'X-Custom-Header';
    this.headerValue = options?.headerValue || 'default-value';
  }

  async transformRequestIn(request, provider, context) {
    // Add custom header (will be used by auth method)
    request._customHeaders = {
      [this.headerName]: this.headerValue
    };
    return request;
  }

  async auth(request, provider) {
    const headers = {
      'authorization': `Bearer ${provider.apiKey}`,
      ...request._customHeaders
    };
    return {
      body: request,
      config: { headers }
    };
  }
};
```

**Usage in config:**

```json
{
  "transformers": [
    {
      "name": "custom-header",
      "path": "/path/to/custom-header-transformer.js",
      "options": {
        "headerName": "X-My-Header",
        "headerValue": "my-value"
      }
    }
  ]
}
```

### Intermediate Transformer: Request/Response Conversion

This example shows how to convert between different API formats.

**Example: Mock API format transformer**

```javascript
// mockapi-transformer.js
module.exports = class MockAPITransformer {
  name = 'mockapi';
  endPoint = '/v1/chat';  // Custom endpoint

  // Convert from MockAPI format to unified format
  async transformRequestOut(request, context) {
    const messages = request.conversation.map(msg => ({
      role: msg.sender,
      content: msg.text
    }));

    return {
      messages,
      model: request.model_id,
      max_tokens: request.max_tokens,
      temperature: request.temp
    };
  }

  // Convert from unified format to MockAPI format
  async transformRequestIn(request, provider, context) {
    return {
      model_id: request.model,
      conversation: request.messages.map(msg => ({
        sender: msg.role,
        text: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
      })),
      max_tokens: request.max_tokens || 4096,
      temp: request.temperature || 0.7
    };
  }

  // Convert MockAPI response to unified format
  async transformResponseIn(response, context) {
    const data = await response.json();

    const unifiedResponse = {
      id: data.request_id,
      object: 'chat.completion',
      created: data.timestamp,
      model: data.model,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: data.reply.text
        },
        finish_reason: data.stop_reason
      }],
      usage: {
        prompt_tokens: data.tokens.input,
        completion_tokens: data.tokens.output,
        total_tokens: data.tokens.input + data.tokens.output
      }
    };

    return new Response(JSON.stringify(unifiedResponse), {
      status: response.status,
      statusText: response.statusText,
      headers: { 'Content-Type': 'application/json' }
    });
  }
};
```

### Advanced Transformer: Streaming Response Processing

This example shows how to handle streaming responses.

**Example: Add custom metadata to streaming responses**

```javascript
// streaming-metadata-transformer.js
module.exports = class StreamingMetadataTransformer {
  name = 'streaming-metadata';

  constructor(options) {
    this.metadata = options?.metadata || {};
    this.logger = null;  // Will be injected by the system
  }

  async transformResponseOut(response, context) {
    const contentType = response.headers.get('Content-Type');

    // Handle streaming response
    if (contentType?.includes('text/event-stream')) {
      return this.transformStream(response, context);
    }

    // Handle non-streaming response
    return response;
  }

  async transformStream(response, context) {
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();

    const transformedStream = new ReadableStream({
      start: async (controller) => {
        const reader = response.body.getReader();
        let buffer = '';

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const line of lines) {
              if (!line.trim() || !line.startsWith('data: ')) {
                controller.enqueue(encoder.encode(line + '\n'));
                continue;
              }

              const data = line.slice(6).trim();
              if (data === '[DONE]') {
                controller.enqueue(encoder.encode(line + '\n'));
                continue;
              }

              try {
                const chunk = JSON.parse(data);

                // Add custom metadata
                if (chunk.choices && chunk.choices[0]) {
                  chunk.choices[0].metadata = this.metadata;
                }

                // Log for debugging
                this.logger?.debug({
                  chunk,
                  context: context.req.id
                }, 'Transformed streaming chunk');

                const modifiedLine = `data: ${JSON.stringify(chunk)}\n\n`;
                controller.enqueue(encoder.encode(modifiedLine));
              } catch (parseError) {
                // If parsing fails, pass through original line
                controller.enqueue(encoder.encode(line + '\n'));
              }
            }
          }
        } catch (error) {
          this.logger?.error({ error }, 'Stream transformation error');
          controller.error(error);
        } finally {
          controller.close();
          reader.releaseLock();
        }
      }
    });

    return new Response(transformedStream, {
      status: response.status,
      statusText: response.statusText,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
      }
    });
  }
};
```

### Real-World Example: Reasoning Content Transformer

This is based on the actual `reasoning.transformer.ts` from the codebase.

```typescript
// reasoning-transformer.ts
import { Transformer, TransformerOptions } from "@wengine-ai/llms";

export class ReasoningTransformer implements Transformer {
  static TransformerName = "reasoning";
  enable: boolean;

  constructor(private readonly options?: TransformerOptions) {
    this.enable = this.options?.enable ?? true;
  }

  // Transform request to add reasoning parameters
  async transformRequestIn(request: UnifiedChatRequest): Promise<UnifiedChatRequest> {
    if (!this.enable) {
      request.thinking = {
        type: "disabled",
        budget_tokens: -1,
      };
      request.enable_thinking = false;
      return request;
    }

    if (request.reasoning) {
      request.thinking = {
        type: "enabled",
        budget_tokens: request.reasoning.max_tokens,
      };
      request.enable_thinking = true;
    }
    return request;
  }

  // Transform response to convert reasoning_content to thinking format
  async transformResponseOut(response: Response): Promise<Response> {
    if (!this.enable) return response;

    const contentType = response.headers.get("Content-Type");

    // Handle non-streaming response
    if (contentType?.includes("application/json")) {
      const jsonResponse = await response.json();
      if (jsonResponse.choices[0]?.message.reasoning_content) {
        jsonResponse.thinking = {
          content: jsonResponse.choices[0].message.reasoning_content
        };
      }
      return new Response(JSON.stringify(jsonResponse), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }

    // Handle streaming response
    if (contentType?.includes("stream")) {
      // [Streaming transformation code here]
      // See the full implementation in the codebase
    }

    return response;
  }
}
```

## Transformer Registration

### Method 1: Static Name (Class-based)

Use this when creating a transformer in TypeScript/ES6:

```typescript
export class MyTransformer implements Transformer {
  static TransformerName = "my-transformer";

  async transformRequestIn(request: UnifiedChatRequest): Promise<any> {
    // Transformation logic
    return request;
  }
}
```

### Method 2: Instance Name (Instance-based)

Use this for JavaScript transformers:

```javascript
module.exports = class MyTransformer {
  constructor(options) {
    this.name = 'my-transformer';
    this.options = options;
  }

  async transformRequestIn(request, provider, context) {
    // Transformation logic
    return request;
  }
};
```

## Applying Transformers

### Global Application (Provider Level)

Apply to all requests for a provider:

```json
{
  "Providers": [
    {
      "NAME": "deepseek",
      "HOST": "https://api.deepseek.com",
      "APIKEY": "your-api-key",
      "transformers": ["anthropic"]
    }
  ]
}
```

### Model-Specific Application

Apply to specific models only:

```json
{
  "transformers": [
    {
      "name": "maxtoken",
      "options": {
        "max_tokens": 8192
      },
      "models": ["deepseek,deepseek-chat"]
    }
  ]
}
```

Note: The model format is `provider,model` (e.g., `deepseek,deepseek-chat`).

### Global Transformers (All Providers)

Apply transformers to all providers:

```json
{
  "transformers": [
    {
      "name": "custom-logger",
      "path": "/path/to/custom-logger.js"
    }
  ]
}
```

### Passing Options

Some transformers accept configuration options:

```json
{
  "transformers": [
    {
      "name": "maxtoken",
      "options": {
        "max_tokens": 8192
      }
    },
    {
      "name": "customparams",
      "options": {
        "custom_param_1": "value1",
        "custom_param_2": 42
      }
    }
  ]
}
```

## Best Practices

### 1. Immutability

Always create new objects rather than mutating existing ones:

```javascript
// Bad
async transformRequestIn(request) {
  request.max_tokens = 4096;
  return request;
}

// Good
async transformRequestIn(request) {
  return {
    ...request,
    max_tokens: request.max_tokens || 4096
  };
}
```

### 2. Error Handling

Always handle errors gracefully:

```javascript
async transformResponseIn(response) {
  try {
    const data = await response.json();
    // Process data
    return new Response(JSON.stringify(processedData), {
      status: response.status,
      headers: response.headers
    });
  } catch (error) {
    this.logger?.error({ error }, 'Transformation failed');
    // Return original response if transformation fails
    return response;
  }
}
```

### 3. Logging

Use the injected logger for debugging:

```javascript
async transformRequestIn(request, provider, context) {
  this.logger?.debug({
    model: request.model,
    provider: provider.name
  }, 'Transforming request');

  // Your transformation logic

  return modifiedRequest;
}
```

### 4. Stream Handling

When handling streams, always:
- Use a buffer to handle incomplete chunks
- Properly release the reader lock
- Handle errors in the stream
- Close the controller when done

```javascript
const transformedStream = new ReadableStream({
  start: async (controller) => {
    const reader = response.body.getReader();
    let buffer = '';

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        // Process stream...
      }
    } catch (error) {
      controller.error(error);
    } finally {
      controller.close();
      reader.releaseLock();
    }
  }
});
```

### 5. Context Usage

The `context` parameter contains useful information:

```javascript
async transformRequestIn(request, provider, context) {
  // Access request ID
  const requestId = context.req.id;

  // Access original request
  const originalRequest = context.req.original;

  // Your transformation logic
}
```

## Testing Your Transformer

### Manual Testing

1. Add your transformer to the config
2. Start the server: `ccr restart`
3. Check logs: `tail -f ~/.claude-code-router/logs/ccr-*.log`
4. Make a test request
5. Verify the output

### Debug Tips

- Add logging to track transformation steps
- Test with both streaming and non-streaming requests
- Verify error handling with invalid inputs
- Check that original responses are returned on error

## Next Steps

- [Advanced Topics](/docs/server/advanced/custom-router) - Advanced routing customization
- [Agents](/docs/server/advanced/agents) - Extending with agents
- [Core Package](/docs/server/intro) - Learn about @wengine-ai/llms
