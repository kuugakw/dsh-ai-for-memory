import test from 'node:test';
import assert from 'node:assert/strict';

import { runMemoryGraphAction } from '../lib/tool-memory-graph.js';

test('relate_discover formats lexical candidates deterministically', async () => {
  const store = {
    discoverRelations() {
      return {
        candidates: [
          {
            from: 'doc:a',
            to: 'doc:b',
            from_label: '文档 A',
            to_label: '文档 B',
            type: 'related_to',
            weight: 0.82,
            evidence: ['共同标签：机械'],
          },
          {
            from: 'doc:c',
            to: 'doc:d',
            type: 'part_of',
            weight: 0.5,
            evidence: [],
          },
        ],
      };
    },
  };

  const output = await runMemoryGraphAction('relate_discover', {
    args: { method: 'lexical', limit: 5 },
    source: { label: '测试' },
    store,
    config: {},
  });

  assert.match(output, /关系候选（测试｜method=lexical｜2 条，尚未写入图谱）/);
  assert.match(output, /\[1\] 文档 A → \[related_to\] → 文档 B/);
  assert.match(output, /证据：共同标签：机械/);
  assert.match(output, /\[2\] doc:c → \[part_of\] → doc:d/);
  assert.match(output, /权重：0\.50/);
});
