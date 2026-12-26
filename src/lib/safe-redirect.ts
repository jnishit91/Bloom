/**
 * Only allow same-site absolute paths as post-auth redirect targets.
 * Rejects external URLs, protocol-relative URLs ("//evil.example"),
 * backslash tricks ("/\\evil.example") and control characters.
 */
export function safeRedirectPath(
  value: string | null | undefined,
  fallback = "/home",
): string {
  if (!value) return fallback;
  if (!value.startsWith("/") || value.startsWith("//")) return fallback;
  if (value.includes("\\") || /[\u0000-\u001f\u007f]/.test(value)) {
    return fallback;
  }
  return value;
}
