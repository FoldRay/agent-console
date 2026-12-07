/** Optional display metadata: a malformed title must never invalidate execution. */
export function normalizeRunTitle(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069<>]/u.test(value)) return;
  const text = value.trim().replace(/\s+/gu, ' ');
  if (!text || Array.from(text).length > 48) return;
  return text;
}
