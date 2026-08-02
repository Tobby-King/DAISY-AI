import { describe, expect, it } from 'vitest';
import { suggestEmbeddingModel } from '../src/core/codeIndex';
import {
  isVisionModel,
  isWeakAtTools,
  suggestCompletionModel,
  suggestModels,
  suggestVisionModel,
  supportsFillInMiddle,
} from '../src/core/ollama';

const installed = (...names: string[]) => names.map((name) => ({ name, size: 0 }));

describe('choosing a coding and reasoning model', () => {
  it('prefers the pair DAISY has been tested with', () => {
    const picked = suggestModels(installed('llama3.1:8b', 'qwen2.5-coder:7b'));
    expect(picked.coding).toBe('qwen2.5-coder:7b');
  });

  it('never routes reasoning to a thinking-style model when anything else is installed', () => {
    const picked = suggestModels(installed('deepseek-r1:7b', 'qwen2.5-coder:7b'));
    expect(picked.reasoning).toBe('qwen2.5-coder:7b');
  });

  it('falls back to a thinking-style model only when it is all there is', () => {
    const picked = suggestModels(installed('deepseek-r1:7b'));
    expect(picked.coding).toBe('deepseek-r1:7b');
    expect(picked.reasoning).toBe('deepseek-r1:7b');
  });

  it('has nothing to say about an empty Ollama', () => {
    expect(suggestModels([])).toEqual({ coding: '', reasoning: '' });
  });

  it('picks a purpose-built code model over a general one', () => {
    // opencoder is a code model; a bare qwen tag is not.
    const picked = suggestModels(installed('qwen2.5:7b', 'opencoder:8b'));
    expect(picked.coding).toBe('opencoder:8b');
  });

  it('still prefers qwen2.5-coder over opencoder, which is the tested default', () => {
    const picked = suggestModels(installed('opencoder:8b', 'qwen2.5-coder:7b'));
    expect(picked.coding).toBe('qwen2.5-coder:7b');
  });

  it('treats opencoder as tool-capable rather than as a last resort', () => {
    const picked = suggestModels(installed('deepseek-r1:7b', 'opencoder:8b'));
    expect(picked.reasoning).toBe('opencoder:8b');
  });
});

describe('flagging models that will not drive the tool protocol', () => {
  it('flags reasoning-style models', () => {
    for (const model of ['deepseek-r1:7b', 'qwq:32b', 'some-thinking-model']) {
      expect(isWeakAtTools(model), model).toBe(true);
    }
  });

  it('does not flag ordinary coder models', () => {
    for (const model of ['qwen2.5-coder:7b', 'opencoder:8b', 'codellama:13b', 'llama3.1:8b']) {
      expect(isWeakAtTools(model), model).toBe(false);
    }
  });
});

describe('choosing a completion model', () => {
  it('prefers a small coder, because a slow suggestion is a useless one', () => {
    expect(suggestCompletionModel(['qwen2.5-coder:7b', 'qwen2.5-coder:1.5b'])).toBe('qwen2.5-coder:1.5b');
    expect(suggestCompletionModel(['opencoder:8b', 'opencoder:1.5b'])).toBe('opencoder:1.5b');
  });

  it('accepts opencoder when no qwen coder is installed', () => {
    expect(suggestCompletionModel(['llava:7b', 'opencoder:8b'])).toBe('opencoder:8b');
  });

  it('returns nothing when no code model is installed', () => {
    expect(suggestCompletionModel(['llava:7b', 'nomic-embed-text'])).toBe('');
  });
});

describe('fill-in-the-middle detection', () => {
  it('recognises the models whose templates accept a suffix', () => {
    for (const model of [
      'qwen2.5-coder:7b',
      'opencoder:8b',
      'opencoder:1.5b',
      'codellama:13b',
      'deepseek-coder:6.7b',
      'starcoder2:3b',
      'codegemma:7b',
    ]) {
      expect(supportsFillInMiddle(model), model).toBe(true);
    }
  });

  it('does not claim fill-in-the-middle for a general chat model', () => {
    for (const model of ['llama3.1:8b', 'mistral:7b', 'llava:7b', 'deepseek-r1:7b']) {
      expect(supportsFillInMiddle(model), model).toBe(false);
    }
  });
});

describe('vision and embedding models', () => {
  it('recognises models that can actually decode an image', () => {
    for (const model of ['llava:7b', 'bakllava', 'moondream', 'minicpm-v', 'qwen2-vl:7b']) {
      expect(isVisionModel(model), model).toBe(true);
    }
    expect(isVisionModel('qwen2.5-coder:7b')).toBe(false);
    expect(isVisionModel('opencoder:8b')).toBe(false);
  });

  it('prefers a configured vision model, but only if it can see', () => {
    const models = installed('llava:7b', 'qwen2.5-coder:7b');
    expect(suggestVisionModel(models, 'llava:7b')).toBe('llava:7b');
    // A text-only model named in settings is ignored rather than sent an image.
    expect(suggestVisionModel(models, 'qwen2.5-coder:7b')).toBe('llava:7b');
    expect(suggestVisionModel(installed('qwen2.5-coder:7b'))).toBe('');
  });

  it('recognises the usual embedding models and nothing else', () => {
    expect(suggestEmbeddingModel(['qwen2.5-coder:7b', 'nomic-embed-text'])).toBe('nomic-embed-text');
    expect(suggestEmbeddingModel(['mxbai-embed-large'])).toBe('mxbai-embed-large');
    expect(suggestEmbeddingModel(['qwen2.5-coder:7b', 'opencoder:8b'])).toBe('');
  });
});
