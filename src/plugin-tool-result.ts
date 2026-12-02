export const PLUGIN_TOOL_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
/** Upper bound for one base64 image payload (characters), ~12 MiB of image bytes. */
export const PLUGIN_TOOL_IMAGE_MAX_BASE64_CHARS = 16 * 1024 * 1024;
export const PLUGIN_TOOL_MAX_PARTS = 16;
export type PluginToolTextPart = { type: "text"; text: string };
export type PluginToolImagePart = { type: "image"; data: string; mimeType: (typeof PLUGIN_TOOL_IMAGE_MIME_TYPES)[number] };
/** Structured tool result: ordered text and image parts, nothing else. */
export type PluginToolResult = { content: Array<PluginToolTextPart | PluginToolImagePart> };

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
function exactKeys(value: object, keys: string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every(key => own.includes(key));
}

/** Validate a plugin tool return value and produce fresh, plain content parts. Strings stay text. Throws on anything else. */
export function normalizePluginToolResult(value: unknown): PluginToolResult["content"] {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (!value || typeof value !== "object" || Array.isArray(value) || !exactKeys(value, ["content"])) throw new Error("Plugin tool must return text or { content: parts }");
  const content = (value as { content: unknown }).content;
  if (!Array.isArray(content) || !content.length || content.length > PLUGIN_TOOL_MAX_PARTS) throw new Error(`Plugin tool content must have 1-${PLUGIN_TOOL_MAX_PARTS} parts`);
  return content.map((part: unknown): PluginToolTextPart | PluginToolImagePart => {
    if (!part || typeof part !== "object" || Array.isArray(part)) throw new Error("Invalid plugin tool content part");
    const { type } = part as { type?: unknown };
    if (type === "text") {
      const { text } = part as { text?: unknown };
      if (!exactKeys(part, ["type", "text"]) || typeof text !== "string") throw new Error("Invalid plugin tool text part");
      return { type: "text", text };
    }
    if (type === "image") {
      const { data, mimeType } = part as { data?: unknown; mimeType?: unknown };
      if (!exactKeys(part, ["type", "data", "mimeType"]) || typeof data !== "string" || typeof mimeType !== "string" ||
          !(PLUGIN_TOOL_IMAGE_MIME_TYPES as readonly string[]).includes(mimeType)) throw new Error("Invalid plugin tool image part");
      if (!data || data.length > PLUGIN_TOOL_IMAGE_MAX_BASE64_CHARS || data.length % 4 !== 0 || !BASE64.test(data)) throw new Error("Invalid plugin tool image data");
      return { type: "image", data, mimeType: mimeType as PluginToolImagePart["mimeType"] };
    }
    throw new Error("Unsupported plugin tool content part type");
  });
}
