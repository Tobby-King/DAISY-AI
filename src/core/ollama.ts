import { ChatMessage, fail, ok, OllamaModel, ToolResult, DEFAULT_CONFIG } from './types';

const MODEL_LIST_TIMEOUT_MS = 10_000;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_STREAM_LINE_CHARS = 1024 * 1024;
const MAX_COMPLETION_CHARS = 8 * 1024 * 1024;

export function resolveHost(configured?: string): string {
  const host = configured || process.env.OLLAMA_HOST || DEFAULT_CONFIG.ollamaHost;
  const withScheme = /^https?:\/\//.test(host) ? host : `http://${host}`;
  return withScheme.replace(/\/+$/, '');
}

export interface StreamOptions {
  model: string;
  messages: ChatMessage[];
  signal?: AbortSignal;
  temperature?: number;
  /** Overrides Ollama's 4096 default, which is smaller than DAISY's prompt. */
  contextTokens?: number;
  keepAlive?: string;
  onToken?(token: string): void;
}

export class OllamaClient {
  constructor(private readonly configuredHost?: string) {}

  get host(): string {
    return resolveHost(this.configuredHost);
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`${this.host}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
    });
  }

  /** True when an Ollama server answers on the configured host. */
  async isRunning(): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const res = await this.request('/api/tags', { signal: controller.signal });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async listModels(): Promise<ToolResult<OllamaModel[]>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MODEL_LIST_TIMEOUT_MS);
    try {
      const res = await this.request('/api/tags', { signal: controller.signal });
      if (!res.ok) return fail(`Ollama replied with HTTP ${res.status}.`);
      const body = (await readJsonLimited(res, MAX_JSON_BYTES)) as { models?: Array<Record<string, any>> };
      const models = (body.models || []).map((m) => ({
        name: String(m.name ?? m.model ?? ''),
        size: Number(m.size ?? 0),
        family: m.details?.family ? String(m.details.family) : undefined,
      }));
      if (models.length === 0) {
        return fail('No Ollama models are installed. Run: ollama pull qwen2.5-coder:7b');
      }
      return ok(models);
    } catch (err) {
      if (isAbort(err)) return fail(`Ollama model discovery timed out after ${MODEL_LIST_TIMEOUT_MS / 1000}s.`);
      return fail(connectionMessage(err, this.host));
    } finally {
      clearTimeout(timer);
    }
  }

  /** Streams a chat completion, returning the full text. */
  async chat(opts: StreamOptions): Promise<ToolResult<string>> {
    let res: Response;
    try {
      res = await this.request('/api/chat', {
        method: 'POST',
        signal: opts.signal,
        body: JSON.stringify({
          model: opts.model,
          messages: opts.messages,
          stream: true,
          keep_alive: opts.keepAlive ?? DEFAULT_CONFIG.keepAlive,
          options: {
            temperature: opts.temperature ?? 0.2,
            num_ctx: opts.contextTokens ?? DEFAULT_CONFIG.contextTokens,
          },
        }),
      });
    } catch (err) {
      if (isAbort(err)) return fail('Cancelled.');
      return fail(connectionMessage(err, this.host));
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      if (res.status === 404) {
        return fail(`Model "${opts.model}" is not installed. Run: ollama pull ${opts.model}`);
      }
      return fail(`Ollama error (HTTP ${res.status}): ${detail.slice(0, 300)}`);
    }
    if (!res.body) return fail('Ollama returned an empty response.');

    let full = '';
    try {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > MAX_STREAM_LINE_CHARS) throw new Error('Ollama stream line exceeded the size limit.');
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const chunk = parseChunk(line);
          if (chunk) {
            full += chunk;
            if (full.length > MAX_COMPLETION_CHARS) throw new Error('Ollama completion exceeded the size limit.');
            opts.onToken?.(chunk);
          }
        }
      }
      const tail = parseChunk(buffer);
      if (tail) {
        full += tail;
        if (full.length > MAX_COMPLETION_CHARS) throw new Error('Ollama completion exceeded the size limit.');
        opts.onToken?.(tail);
      }
    } catch (err) {
      if (isAbort(err)) return fail('Cancelled.');
      return fail(`Stream failed: ${(err as Error).message}`);
    }

    if (!full.trim()) return fail('The model returned an empty response.');
    return ok(full);
  }
}

async function readJsonLimited(response: Response, maxBytes: number): Promise<unknown> {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > maxBytes) throw new Error(`Ollama response exceeded the ${maxBytes}-byte size limit.`);
  if (!response.body) throw new Error('Ollama returned an empty response.');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`Ollama response exceeded the ${maxBytes}-byte size limit.`);
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return JSON.parse(text);
}

function parseChunk(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let obj: { message?: { content?: string }; error?: string };
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null; // ignore malformed keep-alive lines
  }
  if (obj.error) throw new Error(obj.error);
  return obj.message?.content ?? null;
}

function isAbort(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || /abort/i.test(err.message));
}

function connectionMessage(err: unknown, host: string): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/ECONNREFUSED|fetch failed|ENOTFOUND|ECONNRESET/i.test(msg)) {
    return [
      `Cannot reach Ollama at ${host}.`,
      'Start it with "ollama serve", or install it from https://ollama.com/download.',
      'Set OLLAMA_HOST to use a different address.',
    ].join(' ');
  }
  return msg;
}

/**
 * Picks defaults from the installed models.
 *
 * Plan mode needs a model that will follow the tool protocol, which matters
 * more than raw reasoning ability: tested against deepseek-r1:7b, it ignored
 * tool calls entirely and invented APIs that do not exist, while
 * qwen2.5-coder:7b investigated correctly. R1-style models are therefore
 * chosen for reasoning only when nothing else is installed.
 */
export function suggestModels(models: OllamaModel[]): { coding: string; reasoning: string } {
  const names = models.map((m) => m.name);
  const find = (...patterns: RegExp[]) => {
    for (const re of patterns) {
      const hit = names.find((n) => re.test(n));
      if (hit) return hit;
    }
    return undefined;
  };

  const coding = find(/qwen.*coder/i, /qwen/i, /coder/i, /codellama/i) ?? names[0] ?? '';
  const toolCapable = find(
    /qwen.*(instruct|chat)/i,
    /llama3\.[13]/i,
    /mistral/i,
    /qwen.*coder/i,
    /deepseek.*(v3|coder)/i,
  );
  const reasoning = toolCapable ?? coding ?? find(/deepseek/i) ?? '';
  return { coding, reasoning };
}

/** True for models that will not reliably drive DAISY's tool protocol. */
export function isWeakAtTools(model: string): boolean {
  return /r1|reason|think/i.test(model);
}
