/** Escapes LIKE wildcards so user text matches literally, then wraps it for a "contains" match. */
export function containsPattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}
