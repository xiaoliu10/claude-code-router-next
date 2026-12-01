import { describe, expect, it } from "vitest";
import { AnthropicTransformer } from "../transformer/anthropic.transformer";
import {
  formatBase64,
  resolveImageMediaType,
} from "../utils/image";
import { buildRequestBody } from "../utils/gemini.util";

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
const JPEG_BASE64 = "/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==";
const WEBP_BASE64 = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";
const VP8X_WEBP_BASE64 = "UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==";
const WEBP_URL = `data:image/webp;base64,${WEBP_BASE64}`;

function anthropicRequest(content: any[]): any {
  return {
    model: "gemini,gemini-4-hydrogen",
    max_tokens: 64,
    messages: [{ role: "user", content }],
  };
}

async function toUnified(content: any[]): Promise<any> {
  return new AnthropicTransformer().transformRequestOut(anthropicRequest(content));
}

function geminiImagePart(unified: any): any {
  const body = buildRequestBody(unified);
  return body.contents[0].parts.find((part: any) => part.inlineData);
}

describe("image MIME resolution", () => {
  it("preserves an explicit valid image MIME type", () => {
    expect(resolveImageMediaType(" image/JPEG ", PNG_BASE64)).toBe("image/jpeg");
  });

  it.each([undefined, null, "", "undefined", "null", "text/plain"])(
    "ignores an unusable explicit MIME type: %s",
    (value) => {
      expect(resolveImageMediaType(value, PNG_BASE64)).toBe("image/png");
    }
  );

  it("replaces a non-image MIME type on an image block instead of forwarding it", () => {
    // ImageContent is image-only, so the resolver rejects a mismatched type.
    // Gemini builders use this result for file_data.mime_type.
    expect(
      resolveImageMediaType("application/pdf", "https://example.com/doc.pdf")
    ).toBe("image/png");
  });

  it("infers the MIME type from a data URL", () => {
    expect(resolveImageMediaType(undefined, WEBP_URL)).toBe("image/webp");
  });

  it("reads the media type from a data URL with additional parameters", () => {
    const url = `data:image/webp;charset=utf-8;base64,${WEBP_BASE64}`;
    expect(resolveImageMediaType(undefined, url)).toBe("image/webp");
    expect(formatBase64(url)).toBe(WEBP_URL);
  });

  it("infers PNG, JPEG, GIF, and WebP from base64 magic bytes", () => {
    expect(resolveImageMediaType(undefined, PNG_BASE64)).toBe("image/png");
    expect(resolveImageMediaType(undefined, JPEG_BASE64)).toBe("image/jpeg");
    expect(resolveImageMediaType(undefined, "R0lGODlhAQABAIAAAAAAAP///yw=")).toBe(
      "image/gif"
    );
    expect(resolveImageMediaType(undefined, WEBP_BASE64)).toBe("image/webp");
    expect(resolveImageMediaType(undefined, VP8X_WEBP_BASE64)).toBe("image/webp");
  });

  it("falls back to image/png when the format cannot be inferred", () => {
    expect(resolveImageMediaType(undefined, "AAAA")).toBe("image/png");
  });

  it("formats base64 without emitting data:undefined and accepts an existing base64 data URL", () => {
    expect(formatBase64(PNG_BASE64)).toBe(`data:image/png;base64,${PNG_BASE64}`);
    expect(formatBase64(WEBP_URL)).toBe(WEBP_URL);
  });

  it("preserves a non-base64 data URL instead of relabeling its payload as base64", () => {
    const svg = `data:image/svg+xml,${encodeURIComponent("<svg></svg>")}`;
    expect(formatBase64(svg)).toBe(svg);
  });
});

describe("Anthropic image MIME normalization", () => {
  it("normalizes a tool_result image with a missing media_type", async () => {
    const unified = await toUnified([
      {
        type: "tool_result",
        tool_use_id: "call_1",
        content: [
          {
            type: "image",
            source: { type: "base64", data: PNG_BASE64 },
          },
        ],
      },
    ]);

    const image = unified.messages
      .filter((message: any) => message.role === "user")
      .flatMap((message: any) => message.content)
      .find((part: any) => part.type === "image_url");
    expect(image.media_type).toBe("image/png");
    expect(image.image_url.url).toBe(`data:image/png;base64,${PNG_BASE64}`);
  });

  it("normalizes a user image with a missing media_type", async () => {
    const unified = await toUnified([
      {
        type: "image",
        source: { type: "base64", data: JPEG_BASE64 },
      },
    ]);

    const image = unified.messages[0].content[0];
    expect(image.media_type).toBe("image/jpeg");
    expect(image.image_url.url).toBe(`data:image/jpeg;base64,${JPEG_BASE64}`);
  });

  it("infers a data URL source MIME type when media_type is missing", async () => {
    const unified = await toUnified([
      {
        type: "image",
        source: { type: "url", url: WEBP_URL },
      },
    ]);

    const image = unified.messages[0].content[0];
    expect(image.media_type).toBe("image/webp");
    expect(image.image_url.url).toBe(WEBP_URL);
  });
});

describe("Gemini image MIME normalization", () => {
  it("fills file_data.mime_type when an HTTP image has no media_type", () => {
    const body = buildRequestBody({
      model: "gemini-4-hydrogen",
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: { url: "https://example.com/image" },
              media_type: undefined as any,
            },
          ],
        },
      ],
    });

    expect(body.contents[0].parts[0]).toEqual({
      file_data: {
        mime_type: "image/png",
        file_uri: "https://example.com/image",
      },
    });
  });

  it("fills inlineData.mime_type from a parameterized data URL when media_type is missing", () => {
    const body = buildRequestBody({
      model: "gemini-4-hydrogen",
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: { url: `data:image/webp;charset=utf-8;base64,${WEBP_BASE64}` },
              media_type: undefined as any,
            },
          ],
        },
      ],
    });

    expect(body.contents[0].parts[0]).toEqual({
      inlineData: { mime_type: "image/webp", data: WEBP_BASE64 },
    });
  });

  it("fills inlineData.mime_type from a data URL when media_type is missing", () => {
    const body = buildRequestBody({
      model: "gemini-4-hydrogen",
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: { url: `data:image/jpeg;base64,${JPEG_BASE64}` },
              media_type: undefined as any,
            },
          ],
        },
      ],
    });

    expect(body.contents[0].parts[0]).toEqual({
      inlineData: { mime_type: "image/jpeg", data: JPEG_BASE64 },
    });
  });

  it("keeps the complete Anthropic-to-Gemini image path valid for a MIME-less tool screenshot", async () => {
    const unified = await toUnified([
      {
        type: "tool_result",
        tool_use_id: "call_1",
        content: [
          {
            type: "image",
            source: { type: "base64", data: PNG_BASE64 },
          },
        ],
      },
    ]);

    expect(geminiImagePart(unified)).toEqual({
      inlineData: { mime_type: "image/png", data: PNG_BASE64 },
    });
    expect(JSON.stringify(buildRequestBody(unified))).not.toContain(
      "data:undefined"
    );
  });
});
