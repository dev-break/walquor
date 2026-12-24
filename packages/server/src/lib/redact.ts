/** Removes credentials from any text before it reaches logs, job events, alerts or API responses. */
const PATTERNS: [RegExp, string][] = [
  [/AGE-SECRET-KEY-1[0-9A-Z]+/gi, 'AGE-SECRET-KEY-[redacted]'],
  // The lengths are limited: without that, a long line without spaces blocks the process for seconds.
  [/(:\/\/[^:/\s@]{0,256}:)[^@\s]{1,2048}@/g, '$1[redacted]@'],
  [/\b(bot)\d{5,}:[\w-]{20,}/g, '$1[redacted]'],
  [
    /\b(password|passwd|pwd|secret|token|access[_-]?key[_-]?id|secret[_-]?access[_-]?key|cipher[_-]?pass)\b(["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;}]+)/gi,
    '$1$2[redacted]',
  ],
  [/(X-Amz-(?:Signature|Credential|Security-Token)=)[^&\s]+/gi, '$1[redacted]'],
  [/\bwq[a-z]_[A-Za-z0-9_-]{16,}/g, '[redacted-token]'],
];
const literals = new Set<string>();

/** Registers an exact secret value (e.g. a decrypted password) so it is scrubbed wherever it appears. */
export function registerSecret(value: string | null | undefined) {
  if (value && value.length >= 6) literals.add(value);
  if (literals.size > 5000) literals.delete(literals.values().next().value as string);
}

export function redact(text: string): string {
  let out = text;
  for (const s of literals) if (out.includes(s)) out = out.split(s).join('[redacted]');
  for (const [re, to] of PATTERNS) out = out.replace(re, to);
  return out;
}
