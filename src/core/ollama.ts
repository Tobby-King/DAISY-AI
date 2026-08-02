import { ChatMessage, fail, ok, OllamaModel, ToolResult, DEFAULT_CONFIG } from './types';

const MODEL_LIST_TIMEOUT_MS = 10_000;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_STREAM_LINE_CHARS = 1024 * 1024;
const MAX_COMPLETION_CHARS = 1024 * 1024;
const CHAT_TIMEOUT_MS = 5 * 60_000;
/** Inline suggestions are worthless once the user has typed on, so they give up early. */
const COMPLETION_TIMEOUT_MS = 20_000;

export function resolveHost(configured?: string): string {
  const host = configured || process.env.OLLAMA_HOST || DEFAULT_CONFIG.ollamaHost;
  const withScheme = /^https?:\/\//.test(host) ? host : `http://${host}`;
  return withScheme.replace(/\/+$/, '');
}

export interface CompletionOptions {
  model: string;
  prompt: string;
  /** Text after the cursor, for fill-in-the-middle capable models. */
  suffix?: string;
  signal?: AbortSignal;
  temperature?: number;
  maxTokens?: number;
  stop?: string[];
  contextTokens?: number;
  keepAlive?: string;
  timeoutMs?: number;
  /** Send the prompt exactly as written, without the model's chat template. */
  raw?: boolean;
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
      const running = res.ok;
      await res.body?.cancel().catch(() => undefined);
      return running;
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
    const controller = new AbortController();
    const forwardAbort = () => controller.abort();
    opts.signal?.addEventListener('abort', forwardAbort, { once: true });
    if (opts.signal?.aborted) controller.abort();
    const timer = setTimeout(() => controller.abort(), CHAT_TIMEOUT_MS);
    try {
      const result = await this.chatInner({ ...opts, signal: controller.signal });
      if (!result.success && result.error === 'Cancelled.' && !opts.signal?.aborted) {
        return fail(`Ollama chat timed out after ${CHAT_TIMEOUT_MS / 60_000} minutes.`);
      }
      return result;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', forwardAbort);
    }
  }

  private async chatInner(opts: StreamOptions): Promise<ToolResult<string>> {
    let res: Response;
    try {
      res = await this.request('/api/chat', {
        method: 'POST',
        signal: opts.signal,
        body: JSON.stringify({
          model: opts.model,
          // `images` is dropped unless the message actually carries one, so a
          // text-only model never sees an unexpected field.
          messages: opts.messages.map((m) =>
            m.images?.length ? { role: m.role, content: m.content, images: m.images } : { role: m.role, content: m.content },
          ),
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
      const detail = await readTextLimited(res, 4096).catch(() => '');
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
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        if (buffer.length > MAX_STREAM_LINE_CHARS) throw new Error('Ollama stream line exceeded the size limit.');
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

  /**
   * One non-streaming completion. Used for inline suggestions, where the
   * prompt is a fill-in-the-middle template rather than a conversation.
   */
  async complete(opts: CompletionOptions): Promise<ToolResult<string>> {
    const controller = new AbortController();
    const forward = () => controller.abort();
    opts.signal?.addEventListener('abort', forward, { once: true });
    if (opts.signal?.aborted) controller.abort();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? COMPLETION_TIMEOUT_MS);
    try {
      const res = await this.request('/api/generate', {
        method: 'POST',
        signal: controller.signal,
        body: JSON.stringify({
          model: opts.model,
          prompt: opts.prompt,
          suffix: opts.suffix,
          raw: opts.raw ?? false,
          stream: false,
          keep_alive: opts.keepAlive ?? DEFAULT_CONFIG.keepAlive,
          options: {
            temperature: opts.temperature ?? 0.1,
            num_predict: opts.maxTokens ?? 96,
            stop: opts.stop,
            ...(opts.contextTokens ? { num_ctx: opts.contextTokens } : {}),
          },
        }),
      });
      if (!res.ok) {
        if (res.status === 404) return fail(`Model "${opts.model}" is not installed.`);
        return fail(`Ollama error (HTTP ${res.status}).`);
      }
      const body = (await readJsonLimited(res, MAX_JSON_BYTES)) as { response?: string; error?: string };
      if (body.error) return fail(body.error);
      return ok(String(body.response ?? ''));
    } catch (err) {
      if (isAbort(err)) return fail('Cancelled.');
      return fail(connectionMessage(err, this.host));
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', forward);
    }
  }

  /**
   * Embeds one or more strings. Ollama renamed this endpoint, so the newer
   * batch form is tried first and the older single-input form is the fallback.
   */
  async embed(model: string, inputs: string[], signal?: AbortSignal): Promise<ToolResult<number[][]>> {
    if (inputs.length === 0) return ok([]);
    try {
      const res = await this.request('/api/embed', {
        method: 'POST',
        signal,
        body: JSON.stringify({ model, input: inputs }),
      });
      if (res.ok) {
        const body = (await readJsonLimited(res, MAX_JSON_BYTES)) as { embeddings?: number[][]; error?: string };
        if (body.error) return fail(body.error);
        if (Array.isArray(body.embeddings)) return ok(body.embeddings);
      } else if (res.status !== 404) {
        const detail = await readTextLimited(res, 2048).catch(() => '');
        return fail(`Embedding failed (HTTP ${res.status}): ${detail.slice(0, 200)}`);
      } else {
        await res.body?.cancel().catch(() => undefined);
      }
    } catch (err) {
      if (isAbort(err)) return fail('Cancelled.');
      return fail(connectionMessage(err, this.host));
    }

    const vectors: number[][] = [];
    for (const input of inputs) {
      try {
        const res = await this.request('/api/embeddings', {
          method: 'POST',
          signal,
          body: JSON.stringify({ model, prompt: input }),
        });
        if (!res.ok) {
          if (res.status === 404) return fail(`Embedding model "${model}" is not installed. Run: ollama pull ${model}`);
          return fail(`Embedding failed (HTTP ${res.status}).`);
        }
        const body = (await readJsonLimited(res, MAX_JSON_BYTES)) as { embedding?: number[]; error?: string };
        if (body.error) return fail(body.error);
        vectors.push(Array.isArray(body.embedding) ? body.embedding : []);
      } catch (err) {
        if (isAbort(err)) return fail('Cancelled.');
        return fail(connectionMessage(err, this.host));
      }
    }
    return ok(vectors);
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

async function readTextLimited(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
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
      break;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function parseChunk(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let obj: { message?: { content?: string }; error?: string };
  try {
    obj = JSON.parse(trimmed);
  } catch {
    throw new Error('Ollama returned a malformed stream record.');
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

  // A purpose-built code model beats a general one at this job, so opencoder
  // ranks above a bare qwen tag — but below qwen2.5-coder, which is the pair
  // DAISY has actually been tested against.
  const coding = find(/qwen.*coder/i, /opencoder/i, /coder/i, /qwen/i, /codellama/i) ?? names[0] ?? '';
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

/**
 * Models that can actually decode an image. Sending images to a text-only
 * model is worse than refusing: Ollama accepts the field and the model
 * confidently describes something it never saw.
 */
const VISION_PATTERNS = [/llava/i, /bakllava/i, /moondream/i, /vision/i, /-vl\b/i, /vl:/i, /minicpm-v/i, /gemma3/i];

export function isVisionModel(model: string): boolean {
  return VISION_PATTERNS.some((re) => re.test(model));
}

/** Picks an installed vision model, preferring the configured one. */
export function suggestVisionModel(models: OllamaModel[], configured?: string): string {
  if (configured && isVisionModel(configured)) return configured;
  return models.map((m) => m.name).find(isVisionModel) ?? '';
}

/** True for models that will not reliably drive DAISY's tool protocol. */
export function isWeakAtTools(model: string): boolean {
  // qwq and marco-o1 are reasoning models whose names say nothing about it,
  // so they need naming explicitly or they slip through as ordinary picks.
  return /r1|reason|think|qwq|marco-o1/i.test(model);
}

/**
 * True for models trained with fill-in-the-middle, which Ollama exposes through
 * the `suffix` field. Anything else gets a prefix-only completion, which is
 * noticeably worse but still usable.
 */
export function supportsFillInMiddle(model: string): boolean {
  // opencoder belongs here: suggestCompletionModel ranks it for inline
  // completions, so omitting it meant a model could be picked and then driven
  // without the suffix its template accepts.
  return /qwen.*coder|opencoder|codellama|deepseek.*coder|starcoder|codegemma|codestral|stable-?code/i.test(model);
}

/** Picks the best installed model for inline completions. */
export function suggestCompletionModel(names: string[]): string {
  // Small first: a suggestion that arrives after you have typed the next line
  // is worse than none, so a 1.5–3B coder outranks a 7B one here.
  const patterns = [
    /qwen2\.5-coder.*(1\.5b|3b)/i,
    /opencoder.*1\.5b/i,
    /qwen.*coder/i,
    /opencoder/i,
    /deepseek-coder/i,
    /codegemma/i,
    /codellama/i,
    /coder/i,
  ];
  for (const pattern of patterns) {
    const hit = names.find((n) => pattern.test(n));
    if (hit) return hit;
  }
  return '';
}
