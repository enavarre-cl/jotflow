/**
 * Composer slash commands (pure). Lives in `src/shared/` so the webview composer and the host unit
 * tests share one parser. No DOM/VS Code dependency.
 */

/**
 * Parses a `/btw <question>` composer line. Returns the question (possibly empty, when the user typed
 * the bare command) or `null` when the text is not a `/btw` command at all — `/btwx` or a `/btw` in
 * the middle of a message is ordinary text.
 */
export function parseBtw(text: string): string | null {
  const m = /^\/btw(?:\s+([\s\S]*))?$/i.exec(String(text ?? '').trim());
  return m ? (m[1] ?? '').trim() : null;
}
