import * as vscode from 'vscode';

/**
 * The "Jotflow" log: Output panel → Jotflow, and a file in VS Code's logs folder. For diagnosing what
 * the host did (which backend it listed, how long it took, what it ignored). NEVER log API keys,
 * prompts or chat content — only ids, counts, durations and error messages.
 */
let channel: vscode.LogOutputChannel | undefined;

export function log(msg: string): void {
  try {
    channel ??= vscode.window.createOutputChannel('Jotflow', { log: true });
    channel.info(msg);
  } catch { /* no output channel (unit tests) */ }
}
