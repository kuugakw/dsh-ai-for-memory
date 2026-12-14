import test from 'node:test';
import assert from 'node:assert/strict';

import { corpusFingerprint, corpusWorkerKey } from '../lib/corpus-key.js';

test('corpus key changes when a non-newest document is edited', () => {
  const docs = [
    { doc_id: 'a', _file_mtime: 100, _file_size: 10, revision: 1, updated_at: 't1' },
    { doc_id: 'b', _file_mtime: 200, _file_size: 20, revision: 1, updated_at: 't2' },
  ];
  const before = corpusWorkerKey('root', 'gen', docs);
  const edited = docs.map((doc) => (doc.doc_id === 'a' ? { ...doc, _file_mtime: 101 } : doc));
  const after = corpusWorkerKey('root', 'gen', edited);
  assert.notEqual(after, before);
  assert.notEqual(corpusFingerprint(edited), corpusFingerprint(docs));
});

test('corpus key is stable for unchanged documents and includes size/revision', () => {
  const docs = [{ doc_id: 'a', _file_mtime: 1, _file_size: 2, revision: 1 }];
  assert.equal(corpusWorkerKey('root', 'gen', docs), corpusWorkerKey('root', 'gen', docs));
  assert.notEqual(
    corpusWorkerKey('root', 'gen', docs),
    corpusWorkerKey('root', 'gen', [{ ...docs[0], _file_size: 3 }]),
  );
  assert.notEqual(
    corpusWorkerKey('root', 'gen', docs),
    corpusWorkerKey('root', 'gen', [{ ...docs[0], revision: 2 }]),
  );
});
