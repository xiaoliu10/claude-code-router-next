import { builtinWebSearch, UnifiedChatRequest, UnifiedMessage } from "../types/llm";
import { createApiError } from "../api/middleware";
import { Content, ContentListUnion, Part, ToolListUnion } from "@google/genai";
import { resolveImageMediaType } from "./image";

export function cleanupParameters(obj: any, keyName?: string): void {
  if (!obj || typeof obj !== "object") {
    return;
  }

  if (Array.isArray(obj)) {
    obj.forEach((item) => {
      cleanupParameters(item);
    });
    return;
  }

  const validFields = new Set([
    "type",
    "format",
    "title",
    "description",
    "nullable",
    "enum",
    "maxItems",
    "minItems",
    "properties",
    "required",
    "minProperties",
    "maxProperties",
    "minLength",
    "maxLength",
    "pattern",
    "example",
    "anyOf",
    "propertyOrdering",
    "default",
    "items",
    "minimum",
    "maximum",
  ]);

  if (keyName !== "properties") {
    Object.keys(obj).forEach((key) => {
      if (!validFields.has(key)) {
        delete obj[key];
      }
    });
  }

  if (obj.enum && obj.type !== "string") {
    delete obj.enum;
  }

  if (
    obj.type === "string" &&
    obj.format &&
    !["enum", "date-time"].includes(obj.format)
  ) {
    delete obj.format;
  }

  Object.keys(obj).forEach((key) => {
    cleanupParameters(obj[key], key);
  });
}

// Type enum equivalent in JavaScript
const Type = {
  TYPE_UNSPECIFIED: "TYPE_UNSPECIFIED",
  STRING: "STRING",
  NUMBER: "NUMBER",
  INTEGER: "INTEGER",
  BOOLEAN: "BOOLEAN",
  ARRAY: "ARRAY",
  OBJECT: "OBJECT",
  NULL: "NULL",
};

/**
 * Transform the type field from an array of types to an array of anyOf fields.
 * @param {string[]} typeList - List of types
 * @param {Object} resultingSchema - The schema object to modify
 */
function flattenTypeArrayToAnyOf(
  typeList: Array<string>,
  resultingSchema: any
): void {
  if (typeList.includes("null")) {
    resultingSchema["nullable"] = true;
  }
  const listWithoutNull = typeList.filter((type) => type !== "null");

  if (listWithoutNull.length === 1) {
    const upperCaseType = listWithoutNull[0].toUpperCase();
    resultingSchema["type"] = Object.values(Type).includes(upperCaseType)
      ? upperCaseType
      : Type.TYPE_UNSPECIFIED;
  } else {
    resultingSchema["anyOf"] = [];
    for (const i of listWithoutNull) {
      const upperCaseType = i.toUpperCase();
      resultingSchema["anyOf"].push({
        type: Object.values(Type).includes(upperCaseType)
          ? upperCaseType
          : Type.TYPE_UNSPECIFIED,
      });
    }
  }
}

/**
 * Process a JSON schema to make it compatible with the GenAI API
 * @param {Object} _jsonSchema - The JSON schema to process
 * @returns {Object} - The processed schema
 */
function processJsonSchema(_jsonSchema: any): any {
  const genAISchema = {};
  const schemaFieldNames = ["items"];
  const listSchemaFieldNames = ["anyOf"];
  const dictSchemaFieldNames = ["properties"];

  if (_jsonSchema["type"] && _jsonSchema["anyOf"]) {
    throw new Error("type and anyOf cannot be both populated.");
  }

  /*
  This is to handle the nullable array or object. The _jsonSchema will
  be in the format of {anyOf: [{type: 'null'}, {type: 'object'}]}. The
  logic is to check if anyOf has 2 elements and one of the element is null,
  if so, the anyOf field is unnecessary, so we need to get rid of the anyOf
  field and make the schema nullable. Then use the other element as the new
  _jsonSchema for processing. This is because the backend doesn't have a null
  type.
  */
  const incomingAnyOf = _jsonSchema["anyOf"];
  if (
    incomingAnyOf != null &&
    Array.isArray(incomingAnyOf) &&
    incomingAnyOf.length == 2
  ) {
    if (incomingAnyOf[0] && incomingAnyOf[0]["type"] === "null") {
      genAISchema["nullable"] = true;
      _jsonSchema = incomingAnyOf[1];
    } else if (incomingAnyOf[1] && incomingAnyOf[1]["type"] === "null") {
      genAISchema["nullable"] = true;
      _jsonSchema = incomingAnyOf[0];
    }
  }

  if (_jsonSchema["type"] && Array.isArray(_jsonSchema["type"])) {
    flattenTypeArrayToAnyOf(_jsonSchema["type"], genAISchema);
  }

  for (const [fieldName, fieldValue] of Object.entries(_jsonSchema)) {
    // Skip if the fieldValue is undefined or null.
    if (fieldValue == null) {
      continue;
    }

    if (fieldName == "type") {
      if (fieldValue === "null") {
        throw new Error(
          "type: null can not be the only possible type for the field."
        );
      }
      if (Array.isArray(fieldValue)) {
        // we have already handled the type field with array of types in the
        // beginning of this function.
        continue;
      }
      const upperCaseValue = fieldValue.toUpperCase();
      genAISchema["type"] = Object.values(Type).includes(upperCaseValue)
        ? upperCaseValue
        : Type.TYPE_UNSPECIFIED;
    } else if (schemaFieldNames.includes(fieldName)) {
      genAISchema[fieldName] = processJsonSchema(fieldValue);
    } else if (listSchemaFieldNames.includes(fieldName)) {
      const listSchemaFieldValue = [];
      for (const item of fieldValue) {
        if (item["type"] == "null") {
          genAISchema["nullable"] = true;
          continue;
        }
        listSchemaFieldValue.push(processJsonSchema(item));
      }
      genAISchema[fieldName] = listSchemaFieldValue;
    } else if (dictSchemaFieldNames.includes(fieldName)) {
      const dictSchemaFieldValue = {};
      for (const [key, value] of Object.entries(fieldValue)) {
        dictSchemaFieldValue[key] = processJsonSchema(value);
      }
      genAISchema[fieldName] = dictSchemaFieldValue;
    } else {
      // additionalProperties is not included in JSONSchema, skipping it.
      if (fieldName === "additionalProperties") {
        continue;
      }
      genAISchema[fieldName] = fieldValue;
    }
  }
  return genAISchema;
}

/**
 * Transform a tool object
 * @param {Object} tool - The tool object to transform
 * @returns {Object} - The transformed tool object
 */
export function tTool(tool: any): any {
  if (tool.functionDeclarations) {
    for (const functionDeclaration of tool.functionDeclarations) {
      if (functionDeclaration.parameters) {
        if (!Object.keys(functionDeclaration.parameters).includes("$schema")) {
          functionDeclaration.parameters = processJsonSchema(
            functionDeclaration.parameters
          );
        } else {
          if (!functionDeclaration.parametersJsonSchema) {
            functionDeclaration.parametersJsonSchema =
              functionDeclaration.parameters;
            delete functionDeclaration.parameters;
          }
        }
      }
      if (functionDeclaration.response) {
        if (!Object.keys(functionDeclaration.response).includes("$schema")) {
          functionDeclaration.response = processJsonSchema(
            functionDeclaration.response
          );
        } else {
          if (!functionDeclaration.responseJsonSchema) {
            functionDeclaration.responseJsonSchema =
              functionDeclaration.response;
            delete functionDeclaration.response;
          }
        }
      }
    }
  }
  return tool;
}

// A unified thinking block may carry a local stream marker or a foreign
// provider's ID. Only byte-transportable signatures belong on Gemini parts.
function replaySignature(value: unknown): string | undefined {
  if (typeof value !== "string" || /^(?:ccr_|rs_)/.test(value) || /^[a-f0-9]{24}$/i.test(value)) return;
  const match = /^([A-Za-z0-9+/_-]+)(={0,2})$/.exec(value);
  if (!match) return;
  const remainder = match[1].length % 4;
  const padding = match[2].length;
  if (remainder !== 1 && (!padding || padding === (4 - remainder) % 4)) return value;
}

function invalidToolChoice(message: string) {
  return createApiError(message, 400, "invalid_gemini_tool_choice", "invalid_request_error");
}

function buildGeminiTools(request: UnifiedChatRequest) {
  const declarations = (request.tools ?? [])
    .filter(tool => !tool[builtinWebSearch])
    .map(({ function: fn }) => ({
      name: fn.name,
      description: fn.description,
      parametersJsonSchema: fn.parameters,
    }));
  const hasSearch = request.tools?.some(tool => tool[builtinWebSearch]);
  // The Responses normalizer leaves tool_choice in its flat wire shape.
  const choice = request.tool_choice as UnifiedChatRequest["tool_choice"]
    | { type: "function"; name: string } | { type: "web_search" };
  let mode: "AUTO" | "NONE" | "ANY" | "VALIDATED" | undefined;
  let allowedFunctionNames: string[] | undefined;
  if (choice == null || choice === "auto") {
    if (hasSearch && declarations.length) mode = "VALIDATED";
    else if (choice === "auto" && declarations.length) mode = "AUTO";
  } else if (choice === "none") {
    if (declarations.length) mode = "NONE";
  } else if (choice === "required" || choice === "any") {
    if (!declarations.length) {
      throw invalidToolChoice("Gemini requires a declared client function for a required tool choice.");
    }
    mode = "ANY";
  } else if (typeof choice === "object" && choice.type === "function") {
    const name = "function" in choice ? choice.function?.name : choice.name;
    if (!name || !declarations.some(fn => fn.name === name)) {
      throw invalidToolChoice(`Gemini cannot force '${name}': tool_choice must name a declared client function.`);
    }
    mode = "ANY";
    allowedFunctionNames = [name];
  } else {
    throw invalidToolChoice("Gemini supports forcing a declared client function only.");
  }

  // ANY and NONE constrain function declarations only. With a restrictive
  // choice, omit Google Search so it cannot execute independently.
  const tools = [];
  if (declarations.length) tools.push({ functionDeclarations: declarations });
  if (hasSearch && (choice == null || choice === "auto")) tools.push({ googleSearch: {} });
  return {
    tools: tools.length ? tools : undefined,
    ...(mode && {
      toolConfig: {
        ...(mode === "VALIDATED" && { includeServerSideToolInvocations: true }),
        functionCallingConfig: { mode, ...(allowedFunctionNames && { allowedFunctionNames }) },
      },
    }),
  };
}

export function buildRequestBody(
  request: UnifiedChatRequest
): Record<string, any> {
  const contents: any[] = [];
  const toolResponses = request.messages.filter((item) => item.role === "tool");
  const strictToolSignatures = /(?:^|\/)gemini-[34](?:[.-]|$)/i.test(request.model);


  request.messages
    .filter((item) => item.role !== "tool")
    .forEach((message: UnifiedMessage) => {
      let role: "user" | "model";
      if (message.role === "assistant") {
        role = "model";
      } else if (["user", "system"].includes(message.role)) {
        role = "user";
      } else {
        role = "user"; // Default to user if role is not recognized
      }
      const parts: any[] = [];
      const signature = role === "model" ? replaySignature(message.thinking?.signature) : undefined;
      const strictCalls = strictToolSignatures && !!message.tool_calls?.length;
      if (typeof message.content === "string") {
        const part: any = { text: message.content };
        if (signature && !strictCalls) {
          part.thoughtSignature = signature;
        }
        parts.push(part);
      } else if (Array.isArray(message.content)) {
        parts.push(
          ...message.content.map((content) => {
            if (content.type === "text") {
              return {
                text: content.text || "",
              };
            }
            if (content.type === "image_url") {
              if (content.image_url.url.startsWith("http")) {
                return {
                  file_data: {
                    mime_type: resolveImageMediaType(
                      content.media_type,
                      content.image_url.url
                    ),
                    file_uri: content.image_url.url,
                  },
                };
              } else {
                return {
                  inlineData: {
                    mime_type: resolveImageMediaType(
                      content.media_type,
                      content.image_url.url
                    ),
                    data:
                      content.image_url.url?.split(",")?.pop() ||
                      content.image_url.url,
                  },
                };
              }
            }
          })
        );
      } else if (message.content && typeof message.content === "object") {
        // Object like { text: "..." }
        if (message.content.text) {
          parts.push({ text: message.content.text });
        } else {
          parts.push({ text: JSON.stringify(message.content) });
        }
      }

      if (Array.isArray(message.tool_calls)) {
        parts.push(
          ...message.tool_calls.map((toolCall, index) => {
            const part: any = {
              functionCall: {
                id:
                  toolCall.id ||
                  `tool_${Math.random().toString(36).substring(2, 15)}`,
                name: toolCall.function.name,
                args: JSON.parse(toolCall.function.arguments || "{}"),
              },
            };
            if (signature && (!strictCalls || index === 0)) {
              part.thoughtSignature = signature;
            } else if (role === "model" && index === 0 && (strictCalls || message.thinking?.signature)) {
              // Gemini 3/4 require a signature on the first call of each step.
              // Use Google’s documented placeholder for imported unsigned history.
              part.thoughtSignature = "skip_thought_signature_validator";
            }
            return part;
          })
        );
      }

      if (parts.length === 0) {
        parts.push({ text: "" });
      }

      contents.push({
        role,
        parts,
      });

      if (role === "model" && message.tool_calls) {
        const functionResponses = message.tool_calls.map((tool) => {
          const response = toolResponses.find(
            (item) => item.tool_call_id === tool.id
          );
          return {
            functionResponse: {
              name: tool?.function?.name,
              response: { result: response?.content },
            },
          };
        });
        contents.push({
          role: "user",
          parts: functionResponses,
        });
      }
    });

  const generationConfig: any = {};

  if (
    request.reasoning &&
    request.reasoning.effort &&
    request.reasoning.effort !== "none"
  ) {
    generationConfig.thinkingConfig = {
      includeThoughts: true,
    };
    if (request.model.includes("gemini-3")) {
      generationConfig.thinkingConfig.thinkingLevel = request.reasoning.effort;
    } else {
      const thinkingBudgets = request.model.includes("pro")
        ? [128, 32768]
        : [0, 24576];
      let thinkingBudget;
      const max_tokens = request.reasoning.max_tokens;
      if (typeof max_tokens !== "undefined") {
        if (
          max_tokens >= thinkingBudgets[0] &&
          max_tokens <= thinkingBudgets[1]
        ) {
          thinkingBudget = max_tokens;
        } else if (max_tokens < thinkingBudgets[0]) {
          thinkingBudget = thinkingBudgets[0];
        } else if (max_tokens > thinkingBudgets[1]) {
          thinkingBudget = thinkingBudgets[1];
        }
        generationConfig.thinkingConfig.thinkingBudget = thinkingBudget;
      }
    }
  }

  return {
    contents,
    ...buildGeminiTools(request),
    generationConfig,
  };
}

export function transformRequestOut(
  request: Record<string, any>
): UnifiedChatRequest {
  const contents: ContentListUnion = request.contents;
  const tools: ToolListUnion = request.tools;
  const model: string = request.model;
  const max_tokens: number | undefined = request.max_tokens;
  const temperature: number | undefined = request.temperature;
  const stream: boolean | undefined = request.stream;
  const tool_choice: "auto" | "none" | string | undefined = request.tool_choice;

  const unifiedChatRequest: UnifiedChatRequest = {
    messages: [],
    model,
    max_tokens,
    temperature,
    stream,
    tool_choice,
  };

  if (Array.isArray(contents)) {
    contents.forEach((content) => {
      if (typeof content === "string") {
        unifiedChatRequest.messages.push({
          role: "user",
          content,
        });
      } else if (typeof (content as Part).text === "string") {
        unifiedChatRequest.messages.push({
          role: "user",
          content: (content as Part).text || null,
        });
      } else if ((content as Content).role === "user") {
        unifiedChatRequest.messages.push({
          role: "user",
          content:
            (content as Content)?.parts?.map((part: Part) => ({
              type: "text",
              text: part.text || "",
            })) || [],
        });
      } else if ((content as Content).role === "model") {
        unifiedChatRequest.messages.push({
          role: "assistant",
          content:
            (content as Content)?.parts?.map((part: Part) => ({
              type: "text",
              text: part.text || "",
            })) || [],
        });
      }
    });
  }

  if (Array.isArray(tools)) {
    unifiedChatRequest.tools = [];
    tools.forEach((tool) => {
      if (Array.isArray(tool.functionDeclarations)) {
        tool.functionDeclarations.forEach((tool) => {
          unifiedChatRequest.tools!.push({
            type: "function",
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            },
          });
        });
      }
    });
  }

  return unifiedChatRequest;
}

function buildOpenAIUsage(usageMetadata: any) {
  return {
    completion_tokens: usageMetadata?.candidatesTokenCount || 0,
    prompt_tokens: usageMetadata?.promptTokenCount || 0,
    prompt_tokens_details: {
      cached_tokens: usageMetadata?.cachedContentTokenCount || 0,
    },
    total_tokens: usageMetadata?.totalTokenCount || 0,
    output_tokens_details: {
      reasoning_tokens: usageMetadata?.thoughtsTokenCount || 0,
    },
  };
}

function buildGroundingAnnotations(candidate: any) {
  if (!candidate?.groundingMetadata?.groundingChunks?.length) return undefined;
  return candidate.groundingMetadata.groundingChunks.map(
    (groundingChunk: any, index: number) => {
      const support =
        candidate?.groundingMetadata?.groundingSupports?.filter(
          (item: any) => item.groundingChunkIndices?.includes(index)
        );
      return {
        type: "url_citation",
        url_citation: {
          url: groundingChunk?.web?.uri || "",
          title: groundingChunk?.web?.title || "",
          content: support?.[0]?.segment?.text || "",
          start_index: support?.[0]?.segment?.startIndex || 0,
          end_index: support?.[0]?.segment?.endIndex || 0,
        },
      };
    }
  );
}

function buildTrailingMetadataChunk(chunk: any, candidate: any, contentIndex: number) {
  const annotations = candidate ? buildGroundingAnnotations(candidate) : undefined;
  const finishReason = candidate?.finishReason?.toLowerCase() || null;
  return {
    choices:
      finishReason || annotations
        ? [
            {
              delta: annotations ? { role: "assistant", annotations } : {},
              finish_reason: finishReason,
              index: contentIndex,
              logprobs: null,
            },
          ]
        : [],
    created: parseInt(new Date().getTime() / 1000 + "", 10),
    id: chunk.responseId || "",
    model: chunk.modelVersion || "",
    object: "chat.completion.chunk",
    system_fingerprint: "fp_a49d71b8a1",
    ...(chunk.usageMetadata
      ? { usage: buildOpenAIUsage(chunk.usageMetadata) }
      : {}),
  };
}

export async function transformResponseOut(
  response: Response,
  providerName: string,
  logger?: any
): Promise<Response> {
  if (response.headers.get("Content-Type")?.includes("application/json")) {
    const jsonResponse: any = await response.json();
    logger?.debug({ response: jsonResponse }, `${providerName} response:`);

    // Extract thinking content from parts with thought: true
    let thinkingContent = "";
    let thinkingSignature = "";

    const parts = jsonResponse.candidates[0]?.content?.parts || [];
    const nonThinkingParts: Part[] = [];

    for (const part of parts) {
      if (part.text && part.thought === true) {
        thinkingContent += part.text;
      } else {
        nonThinkingParts.push(part);
      }
    }

    // Get thoughtSignature from functionCall args or usageMetadata
    thinkingSignature = parts.find(
      (part: any) => part.thoughtSignature
    )?.thoughtSignature;

    const tool_calls =
      nonThinkingParts
        ?.filter((part: Part) => part.functionCall)
        ?.map((part: Part) => ({
          id:
            part.functionCall?.id ||
            `tool_${Math.random().toString(36).substring(2, 15)}`,
          type: "function",
          function: {
            name: part.functionCall?.name,
            arguments: JSON.stringify(part.functionCall?.args || {}),
          },
        })) || [];

    const textContent =
      nonThinkingParts
        ?.filter((part: Part) => part.text)
        ?.map((part: Part) => part.text)
        ?.join("\n") || "";

    const res = {
      id: jsonResponse.responseId,
      choices: [
        {
          finish_reason:
            (
              jsonResponse.candidates[0].finishReason as string
            )?.toLowerCase() || null,
          index: 0,
          message: {
            content: textContent,
            role: "assistant",
            tool_calls: tool_calls.length > 0 ? tool_calls : undefined,
            // Add thinking as separate field if available
            ...(thinkingSignature && {
              thinking: {
                content: thinkingContent || "(no content)",
                signature: thinkingSignature,
              },
            }),
          },
        },
      ],
      created: parseInt(new Date().getTime() / 1000 + "", 10),
      model: jsonResponse.modelVersion,
      object: "chat.completion",
      usage: buildOpenAIUsage(jsonResponse.usageMetadata),
    };
    return new Response(JSON.stringify(res), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } else if (response.headers.get("Content-Type")?.includes("stream")) {
    if (!response.body) {
      return response;
    }

    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let signatureSent = false;
    let contentSent = false;
    let hasThinkingContent = false;
    let pendingContent = "";
    let contentIndex = 0;
    let toolCallIndex = -1;

    const stream = new ReadableStream({
      async start(controller) {
        const processLine = async (
          line: string,
          controller: ReadableStreamDefaultController
        ) => {
          if (line.startsWith("data: ")) {
            const chunkStr = line.slice(6).trim();
            if (chunkStr) {
              logger?.debug({ chunkStr }, `${providerName} chunk:`);
              try {
                const chunk = JSON.parse(chunkStr);

                // Check if chunk has valid structure; trailing usage-only frames
                // may omit candidates while still carrying final usageMetadata.
                if (!chunk.candidates || !chunk.candidates[0]) {
                  if (chunk.usageMetadata) {
                    controller.enqueue(
                      encoder.encode(
                        `data: ${JSON.stringify(
                          buildTrailingMetadataChunk(chunk, undefined, contentIndex)
                        )}\n\n`
                      )
                    );
                    return;
                  }
                  logger?.debug({ chunkStr }, `Invalid chunk structure`);
                  return;
                }

                const candidate = chunk.candidates[0];
                let emittedTerminalOrUsage = false;
                const parts = candidate.content?.parts || [];

                parts
                  .filter((part: any) => part.text && part.thought === true)
                  .forEach((part: any) => {
                    if (!hasThinkingContent) {
                      hasThinkingContent = true;
                    }
                    const thinkingChunk = {
                      choices: [
                        {
                          delta: {
                            role: "assistant",
                            content: null,
                            thinking: {
                              content: part.text,
                            },
                          },
                          finish_reason: null,
                          index: contentIndex,
                          logprobs: null,
                        },
                      ],
                      created: parseInt(new Date().getTime() / 1000 + "", 10),
                      id: chunk.responseId || "",
                      model: chunk.modelVersion || "",
                      object: "chat.completion.chunk",
                      system_fingerprint: "fp_a49d71b8a1",
                    };
                    controller.enqueue(
                      encoder.encode(
                        `data: ${JSON.stringify(thinkingChunk)}\n\n`
                      )
                    );
                  });

                let signature = parts.find(
                  (part: Part) => part.thoughtSignature
                )?.thoughtSignature;
                if (signature && !signatureSent) {
                  if (!hasThinkingContent) {
                    const thinkingChunk = {
                      choices: [
                        {
                          delta: {
                            role: "assistant",
                            content: null,
                            thinking: {
                              content: "(no content)",
                            },
                          },
                          finish_reason: null,
                          index: contentIndex,
                          logprobs: null,
                        },
                      ],
                      created: parseInt(new Date().getTime() / 1000 + "", 10),
                      id: chunk.responseId || "",
                      model: chunk.modelVersion || "",
                      object: "chat.completion.chunk",
                      system_fingerprint: "fp_a49d71b8a1",
                    };
                    controller.enqueue(
                      encoder.encode(
                        `data: ${JSON.stringify(thinkingChunk)}\n\n`
                      )
                    );
                  }
                  const signatureChunk = {
                    choices: [
                      {
                        delta: {
                          role: "assistant",
                          content: null,
                          thinking: {
                            signature,
                          },
                        },
                        finish_reason: null,
                        index: contentIndex,
                        logprobs: null,
                      },
                    ],
                    created: parseInt(new Date().getTime() / 1000 + "", 10),
                    id: chunk.responseId || "",
                    model: chunk.modelVersion || "",
                    object: "chat.completion.chunk",
                    system_fingerprint: "fp_a49d71b8a1",
                  };
                  controller.enqueue(
                    encoder.encode(
                      `data: ${JSON.stringify(signatureChunk)}\n\n`
                    )
                  );
                  signatureSent = true;
                  contentIndex++;
                  if (pendingContent) {
                    const res = {
                      choices: [
                        {
                          delta: {
                            role: "assistant",
                            content: pendingContent,
                          },
                          finish_reason: null,
                          index: contentIndex,
                          logprobs: null,
                        },
                      ],
                      created: parseInt(new Date().getTime() / 1000 + "", 10),
                      id: chunk.responseId || "",
                      model: chunk.modelVersion || "",
                      object: "chat.completion.chunk",
                      system_fingerprint: "fp_a49d71b8a1",
                    };

                    controller.enqueue(
                      encoder.encode(`data: ${JSON.stringify(res)}\n\n`)
                    );

                    pendingContent = "";
                    if (!contentSent) {
                      contentSent = true;
                    }
                  }
                }

                const tool_calls = parts
                  .filter((part: Part) => part.functionCall)
                  .map((part: Part) => ({
                    id:
                      part.functionCall?.id ||
                      `ccr_tool_${Math.random().toString(36).substring(2, 15)}`,
                    type: "function",
                    function: {
                      name: part.functionCall?.name,
                      arguments: JSON.stringify(part.functionCall?.args || {}),
                    },
                  }));

                const textContent = parts
                  .filter((part: Part) => part.text && part.thought !== true)
                  .map((part: Part) => part.text)
                  .join("\n");

                if (!textContent && signatureSent && !contentSent) {
                  const emptyContentChunk = {
                    choices: [
                      {
                        delta: {
                          role: "assistant",
                          content: "(no content)",
                        },
                        index: contentIndex,
                        finish_reason: null,
                        logprobs: null,
                      },
                    ],
                    created: parseInt(new Date().getTime() / 1000 + "", 10),
                    id: chunk.responseId || "",
                    model: chunk.modelVersion || "",
                    object: "chat.completion.chunk",
                    system_fingerprint: "fp_a49d71b8a1",
                  };
                  controller.enqueue(
                    encoder.encode(
                      `data: ${JSON.stringify(emptyContentChunk)}\n\n`
                    )
                  );

                  if (!contentSent) {
                    contentSent = true;
                  }
                }

                if (hasThinkingContent && textContent && !signatureSent) {
                  if (chunk.modelVersion?.includes("3")) {
                    pendingContent += textContent;
                    if (chunk.usageMetadata) {
                      controller.enqueue(
                        encoder.encode(
                          `data: ${JSON.stringify(
                            buildTrailingMetadataChunk(chunk, candidate, contentIndex)
                          )}\n\n`
                        )
                      );
                    }
                    return;
                  } else {
                    const signatureChunk = {
                      choices: [
                        {
                          delta: {
                            role: "assistant",
                            content: null,
                            thinking: {
                              signature: `ccr_${+new Date()}`,
                            },
                          },
                          finish_reason: null,
                          index: contentIndex,
                          logprobs: null,
                        },
                      ],
                      created: parseInt(new Date().getTime() / 1000 + "", 10),
                      id: chunk.responseId || "",
                      model: chunk.modelVersion || "",
                      object: "chat.completion.chunk",
                      system_fingerprint: "fp_a49d71b8a1",
                    };
                    controller.enqueue(
                      encoder.encode(
                        `data: ${JSON.stringify(signatureChunk)}\n\n`
                      )
                    );
                    signatureSent = true;
                  }
                }

                if (textContent) {
                  if (!pendingContent) contentIndex++;
                  const res = {
                    choices: [
                      {
                        delta: {
                          role: "assistant",
                          content: textContent,
                        },
                        finish_reason:
                          candidate.finishReason?.toLowerCase() || null,
                        index: contentIndex,
                        logprobs: null,
                      },
                    ],
                    created: parseInt(new Date().getTime() / 1000 + "", 10),
                    id: chunk.responseId || "",
                    model: chunk.modelVersion || "",
                    object: "chat.completion.chunk",
                    system_fingerprint: "fp_a49d71b8a1",
                    usage: buildOpenAIUsage(chunk.usageMetadata),
                  };

                  const textAnnotations = buildGroundingAnnotations(candidate);
                  if (textAnnotations) {
                    (res.choices[0].delta as any).annotations = textAnnotations;
                  }
                  controller.enqueue(
                    encoder.encode(`data: ${JSON.stringify(res)}\n\n`)
                  );
                  emittedTerminalOrUsage = true;

                  if (!contentSent && textContent) {
                    contentSent = true;
                  }
                }

                if (tool_calls.length > 0) {
                  tool_calls.forEach((tool) => {
                    contentIndex++;
                    toolCallIndex++;
                    const res = {
                      choices: [
                        {
                          delta: {
                            role: "assistant",
                            tool_calls: [
                              {
                                ...tool,
                                index: toolCallIndex,
                              },
                            ],
                          },
                          finish_reason:
                            candidate.finishReason?.toLowerCase() || null,
                          index: contentIndex,
                          logprobs: null,
                        },
                      ],
                      created: parseInt(new Date().getTime() / 1000 + "", 10),
                      id: chunk.responseId || "",
                      model: chunk.modelVersion || "",
                      object: "chat.completion.chunk",
                      system_fingerprint: "fp_a49d71b8a1",
                      usage: buildOpenAIUsage(chunk.usageMetadata),
                    };

                    const toolAnnotations = buildGroundingAnnotations(candidate);
                    if (toolAnnotations) {
                      (res.choices[0].delta as any).annotations = toolAnnotations;
                    }
                    controller.enqueue(
                      encoder.encode(`data: ${JSON.stringify(res)}\n\n`)
                    );
                    emittedTerminalOrUsage = true;
                  });

                  if (!contentSent && textContent) {
                    contentSent = true;
                  }
                }

                // Gemini commonly delivers the final finishReason and usageMetadata
                // (including cachedContentTokenCount) on a trailing frame with an
                // empty text part ({ text: "" }) and no functionCall.
                if (
                  !emittedTerminalOrUsage &&
                  (candidate.finishReason ||
                    chunk.usageMetadata ||
                    candidate?.groundingMetadata?.groundingChunks?.length)
                ) {
                  controller.enqueue(
                    encoder.encode(
                      `data: ${JSON.stringify(
                        buildTrailingMetadataChunk(chunk, candidate, contentIndex)
                      )}\n\n`
                    )
                  );
                }
              } catch (error: any) {
                logger?.error(
                  `Error parsing ${providerName} stream chunk`,
                  chunkStr,
                  error.message
                );
              }
            }
          }
        };

        const reader = response.body!.getReader();
        let buffer = "";
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              if (buffer) {
                await processLine(buffer, controller);
              }
              break;
            }

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");

            buffer = lines.pop() || "";

            for (const line of lines) {
              await processLine(line, controller);
            }
          }
        } catch (error) {
          controller.error(error);
        } finally {
          controller.close();
        }
      },
    });

    return new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
}
