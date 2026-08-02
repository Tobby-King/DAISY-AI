'use strict';
/**
 * A scriptable stand-in for the Ollama HTTP API. Tests push canned assistant
 * replies onto `script`; each /api/chat request pops one and streams it back
 * token by token, exactly as Ollama does (newline-delimited JSON).
 */
const http = require('http');

function createFakeOllama() {
  const state = {
    script: [],                       // canned replies, FIFO
    requests: [],                     // {model, messages}
    models: [
      { name: 'qwen2.5-coder:7b', size: 4_700_000_000, details: { family: 'qwen2' } },
      { name: 'deepseek-r1:7b', size: 4_700_000_000, details: { family: 'qwen2' } },
    ],
    tagsFail: false,
    chatStatus: 200,
    tokenDelayMs: 0,
    completion: '',                   // canned /api/generate response
    completions: [],                  // {model, prompt, suffix} received
    embedRequests: [],                // {model, input}
  };

  const server = http.createServer((req, res) => {
    if (req.url === '/api/tags') {
      if (state.tagsFail) {
        res.writeHead(500).end('boom');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: state.models }));
      return;
    }

    if (req.url === '/api/chat' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', async () => {
        try {
          state.requests.push(JSON.parse(body));
        } catch {
          state.requests.push({ unparsed: body });
        }
        if (state.chatStatus !== 200) {
          res.writeHead(state.chatStatus).end('model not found');
          return;
        }
        const reply = state.script.length ? state.script.shift() : 'No script left.';
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });

        // Stream in small chunks so partial-output and abort paths are exercised.
        const chunks = String(reply).match(/[\s\S]{1,12}/g) || [];
        let aborted = false;
        req.on('aborted', () => (aborted = true));
        res.on('close', () => (aborted = true));
        for (const chunk of chunks) {
          if (aborted) return;
          res.write(JSON.stringify({ message: { content: chunk }, done: false }) + '\n');
          if (state.tokenDelayMs) await new Promise((r) => setTimeout(r, state.tokenDelayMs));
        }
        if (!aborted) {
          res.write(JSON.stringify({ message: { content: '' }, done: true }) + '\n');
          res.end();
        }
      });
      return;
    }

    // Inline suggestions: one non-streaming completion, with FIM `suffix`.
    if (req.url === '/api/generate' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        let parsed = {};
        try {
          parsed = JSON.parse(body);
        } catch {
          parsed = { unparsed: body };
        }
        state.completions.push(parsed);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ response: state.completion, done: true }));
      });
      return;
    }

    // Embeddings: a deterministic vector per input, so semantic ranking is
    // exercised without shipping a model.
    if (req.url === '/api/embed' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        let parsed = { input: [] };
        try {
          parsed = JSON.parse(body);
        } catch {
          /* recorded as-is below */
        }
        state.embedRequests.push(parsed);
        const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
        const embeddings = inputs.map((text) => {
          const value = String(text);
          // Three crude features are enough to make similarity meaningful.
          return [
            (value.match(/login/gi) || []).length,
            (value.match(/number|math|add/gi) || []).length,
            value.length / 1000,
          ];
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ embeddings }));
      });
      return;
    }

    res.writeHead(404).end();
  });

  return {
    state,
    listen() {
      return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
      });
    },
    close() {
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

const fence = (obj) => '```daisy-tool\n' + JSON.stringify(obj) + '\n```';

module.exports = { createFakeOllama, fence };
