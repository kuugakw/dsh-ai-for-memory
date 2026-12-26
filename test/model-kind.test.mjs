import test from 'node:test';
import assert from 'node:assert/strict';

import { inferModelKind } from '../lib/model-kind.js';

test('model kind heuristics identify rerankers, embeddings, chat and unknown files', () => {
  assert.equal(inferModelKind(''), '');
  assert.equal(inferModelKind(null), '');
  assert.equal(inferModelKind('jina-reranker.gguf'), 'Rerank');
  assert.equal(inferModelKind('cross-encoder.gguf'), 'Rerank');
  assert.equal(inferModelKind('bge-m3.gguf'), 'Embedding');
  assert.equal(inferModelKind('e5-small.gguf'), 'Embedding');
  assert.equal(inferModelKind('qwen-chat.gguf'), 'Chat');
  assert.equal(inferModelKind('gguf'), '');
});
