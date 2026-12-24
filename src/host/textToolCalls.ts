/**
 * Tool calls that arrive as TEXT instead of as structured `tool_calls`.
 *
 * A model writes a tool call in its own markup and the backend is supposed to turn it into a
 * structured call. Some backends miss it now and then (seen with Gemma 4 on OpenRouter/Modal): the
 * markup comes through as plain text — in the answer or in the reasoning — and the stream ends with
 * `finish_reason: stop`, so the turn would end with the markup shown as the reply. `adoptTextToolCalls`
 * recognises that markup and turns it back into calls so the tool loop carries on.
 *
 * Two shapes are understood:
 *  - Gemma:  <|tool_call>call:NAME{key:<|"|>text<|"|>,n:3}<tool_call|>
 *  - Hermes/Qwen:  <tool_call>{"name":"NAME","arguments":{…}}</tool_call>
 * Only calls to a tool that was actually offered, whose arguments parse completely, are adopted;
 * anything else is left in the text untouched. Pure: no vscode, no I/O.
 */

export interface TextToolCall { name: string; arguments: string }

const GEMMA_OPEN = '<|tool_call>';
const GEMMA_ENDS = ['<tool_call|>', '<|tool_response>', GEMMA_OPEN]; // the closing token is often not emitted
const GEMMA_QUOTE = '<|"|>';
const HERMES = /<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/g;

/** Recursive-descent reader for Gemma's argument syntax (JSON-like, bare keys, `<|"|>` strings). */
class GemmaArgs {
  private i = 0;
  constructor(private readonly s: string) {}

  /** The whole text as one object, or undefined if it is not exactly that. */
  static parse(s: string): Record<string, unknown> | undefined {
    const p = new GemmaArgs(s);
    try {
      const v = p.object();
      p.ws();
      return p.i === s.length ? v : undefined;
    } catch { return undefined; }
  }

  private ws(): void { while (/\s/.test(this.s[this.i] ?? '')) this.i++; }
  private eat(tok: string): boolean {
    if (!this.s.startsWith(tok, this.i)) return false;
    this.i += tok.length;
    return true;
  }
  private expect(tok: string): void { if (!this.eat(tok)) throw new Error('expected ' + tok); }

  private object(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    this.ws(); this.expect('{'); this.ws();
    if (this.eat('}')) return out;
    for (;;) {
      this.ws();
      const key = this.string() ?? this.bare(/[\w.$-]/);
      if (!key) throw new Error('expected a key');
      this.ws(); this.expect(':');
      out[key] = this.value();
      this.ws();
      if (this.eat('}')) return out;
      this.expect(',');
    }
  }

  private array(): unknown[] {
    const out: unknown[] = [];
    this.expect('['); this.ws();
    if (this.eat(']')) return out;
    for (;;) {
      out.push(this.value());
      this.ws();
      if (this.eat(']')) return out;
      this.expect(',');
    }
  }

  private value(): unknown {
    this.ws();
    if (this.s[this.i] === '{') return this.object();
    if (this.s[this.i] === '[') return this.array();
    const str = this.string();
    if (str !== undefined) return str;
    const word = this.bare(/[\w.+-]/);
    if (/^(true|True)$/.test(word)) return true;
    if (/^(false|False)$/.test(word)) return false;
    if (/^(null|None)$/.test(word)) return null;
    if (word && Number.isFinite(Number(word))) return Number(word);
    throw new Error('expected a value');
  }

  /** A `<|"|>…<|"|>` string (raw, no escapes) or a JSON `"…"` one; undefined if none starts here. */
  private string(): string | undefined {
    if (this.eat(GEMMA_QUOTE)) {
      const end = this.s.indexOf(GEMMA_QUOTE, this.i);
      if (end < 0) throw new Error('unterminated string');
      const v = this.s.slice(this.i, end);
      this.i = end + GEMMA_QUOTE.length;
      return v;
    }
    if (this.s[this.i] !== '"') return undefined;
    const m = /^"(?:[^"\\]|\\.)*"/.exec(this.s.slice(this.i));
    if (!m) throw new Error('unterminated string');
    this.i += m[0].length;
    return JSON.parse(m[0]) as string;
  }

  private bare(ok: RegExp): string {
    const from = this.i;
    while (this.i < this.s.length && ok.test(this.s[this.i])) this.i++;
    return this.s.slice(from, this.i);
  }
}

/** Calls written as text in `text`, and the text without them; null when there are none. */
export function extractTextToolCalls(text: string, offered: ReadonlySet<string>): { calls: TextToolCall[]; rest: string } | null {
  if (!text || (!text.includes(GEMMA_OPEN) && !text.includes('<tool_call>'))) return null;
  const calls: TextToolCall[] = [];
  let rest = '';
  let pos = 0;
  // Gemma blocks: from the opening token to the closing one (or to whatever ends the block).
  for (let open = text.indexOf(GEMMA_OPEN); open >= 0; open = text.indexOf(GEMMA_OPEN, pos)) {
    const bodyStart = open + GEMMA_OPEN.length;
    let bodyEnd = text.length;
    let blockEnd = text.length;
    for (const tok of GEMMA_ENDS) {
      const at = text.indexOf(tok, bodyStart);
      if (at >= 0 && at < bodyEnd) { bodyEnd = at; blockEnd = tok === GEMMA_ENDS[0] ? at + tok.length : at; }
    }
    const m = /^\s*call:([\w.-]+)\s*(\{[\s\S]*)$/.exec(text.slice(bodyStart, bodyEnd));
    const args = m && offered.has(m[1]) ? GemmaArgs.parse(m[2].trimEnd()) : undefined;
    if (m && args) {
      calls.push({ name: m[1], arguments: JSON.stringify(args) });
      rest += text.slice(pos, open);
    } else {
      rest += text.slice(pos, blockEnd); // not a call we can run: leave it as it came
    }
    pos = blockEnd;
    if (blockEnd <= open) break; // defensive: never loop without advancing
  }
  rest += text.slice(pos);
  // Hermes/Qwen blocks: strict JSON between the tags.
  rest = rest.replace(HERMES, (whole: string, json: string) => {
    try {
      const j = JSON.parse(json) as { name?: unknown; arguments?: unknown };
      if (typeof j.name !== 'string' || !offered.has(j.name)) return whole;
      const a = typeof j.arguments === 'string' ? JSON.parse(j.arguments || '{}') as unknown : j.arguments ?? {};
      if (!a || typeof a !== 'object' || Array.isArray(a)) return whole;
      calls.push({ name: j.name, arguments: JSON.stringify(a) });
      return '';
    } catch { return whole; }
  });
  return calls.length ? { calls, rest: rest.trim() } : null;
}

/**
 * If a reply carries no structured tool calls but has them written as text, moves them into
 * `toolCalls` (and out of the text). The answer is looked at first; the reasoning only when there
 * is no answer — a model that answered is not asking for a tool. Returns how many were adopted.
 */
export function adoptTextToolCalls(
  res: { answer: string; thinking: string; toolCalls?: { id: string; name: string; arguments: string }[] },
  offered: readonly { name: string }[] | undefined,
  idPrefix: string,
): number {
  if (res.toolCalls?.length || !offered?.length) return 0;
  const names = new Set(offered.map((t) => t.name));
  const field = res.answer.trim() ? 'answer' : 'thinking';
  const found = extractTextToolCalls(res[field], names);
  if (!found) return 0;
  res.toolCalls = found.calls.map((c, i) => ({ id: `call_${idPrefix}_${i}`, ...c }));
  res[field] = found.rest;
  return found.calls.length;
}
