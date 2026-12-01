const DEFAULT_IMAGE_MEDIA_TYPE = "image/png";

/**
 * Pick an explicit MIME type before trying to infer one. Clients occasionally
 * omit the type (or send the literal string "undefined" after serializing a
 * JavaScript value), so neither value is safe to forward to an upstream.
 */
function normalizeImageMediaType(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const mediaType = value.trim().toLowerCase();
  if (!mediaType || mediaType === "undefined" || mediaType === "null") {
    return undefined;
  }
  // Data URLs and image MIME types are case-insensitive. Keep arbitrary MIME
  // strings valid rather than hard-coding an allowlist; inline binary data is
  // normally a common raster format.
  if (!/^image\/[a-z0-9!#$&^_.+-]+$/i.test(mediaType)) {
    return undefined;
  }
  return mediaType;
}

/** Extract the raw payload from either a data URL or bare base64. */
function imageDataOnly(value: unknown): string {
  if (typeof value !== "string") return "";
  const comma = value.indexOf(",");
  if (value.slice(0, 5).toLowerCase() === "data:" && comma !== -1) {
    return value.slice(comma + 1);
  }
  const marker = /(?:^|;)base64,/i.exec(value);
  if (marker) {
    return value.slice(marker.index + marker[0].length);
  }
  return value;
}

/**
 * Resolve the MIME type of an image without trusting a missing client field.
 * Priority: explicit value, data URL prefix, magic bytes, then a safe default.
 */
export function resolveImageMediaType(
  mediaType: unknown,
  ...sources: unknown[]
): string {
  const explicit = normalizeImageMediaType(mediaType);
  if (explicit) return explicit;

  for (const source of sources) {
    if (typeof source !== "string") continue;
    const prefix = /^data:([^;,]+)[;,]/i.exec(source);
    if (prefix) {
      const inferred = normalizeImageMediaType(prefix[1]);
      if (inferred) return inferred;
    }
  }

  for (const source of sources) {
    const data = imageDataOnly(source);
    const match = /^([A-Za-z0-9+/]{4}){1,4}/.exec(data);
    if (!match) continue;
    const hex = Buffer.from(match[0], "base64").toString("hex");
    // PNG, JPEG, GIF, and WebP cover the formats normally returned by tools.
    if (hex.startsWith("89504e470d0a1a0a")) return "image/png";
    if (hex.startsWith("ffd8ff")) return "image/jpeg";
    if (hex.startsWith("47494638")) return "image/gif";
    if (hex.startsWith("52494646") && hex.slice(16, 24) === "57454250") {
      return "image/webp";
    }
  }

  return DEFAULT_IMAGE_MEDIA_TYPE;
}

export const formatBase64 = (data: string, media_type?: string): string => {
  // This helper promises base64 output. If a caller already supplied a
  // non-base64 data URL (for example percent-encoded SVG), preserve it rather
  // than relabeling undecoded text as base64 and corrupting the payload.
  if (/^data:/i.test(data) && !/(?:^|;)base64[,;]/i.test(data)) {
    return data;
  }
  const payload = imageDataOnly(data);
  return `data:${resolveImageMediaType(media_type, data)};base64,${payload}`;
};
