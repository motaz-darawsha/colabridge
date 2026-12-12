import { extractText } from './colab-client.js';

/**
 * Converts an upstream MCP CallToolResult into a plain JS value. Google's MCP
 * tools return JSON encoded as a text content block; structuredContent is used
 * when present.
 */
export function parseToolResult(result) {
  if (result?.structuredContent !== undefined) return result.structuredContent;
  const text = extractText(result);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function asArray(value, key) {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value[key])) return value[key];
  return [];
}

export function resourceName(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value.name === 'string') return value.name;
  return null;
}
