// diff.js: unified-diff structure (statuses, line maps, review units).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDiff, fileNewLines, lineInDiff } from '../src/diff.js';

const GIT_DIFF = [
  'diff --git a/new.txt b/new.txt',
  'new file mode 100644',
  'index 0000000..e69de29',
  '--- /dev/null',
  '+++ b/new.txt',
  '@@ -0,0 +1,2 @@',
  '+hello',
  '+world',
  'diff --git a/gone.txt b/gone.txt',
  'deleted file mode 100644',
  'index e69de29..0000000',
  '--- a/gone.txt',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-bye',
  'diff --git a/old-name.js b/new-name.js',
  'similarity index 100%',
  'rename from old-name.js',
  'rename to new-name.js',
  '',
].join('\n');

test('parseDiff records added/deleted/renamed status from git headers', () => {
  const { byPath, stats } = parseDiff(GIT_DIFF);
  assert.equal(byPath.get('new.txt').status, 'added');
  assert.equal(byPath.get('gone.txt').status, 'deleted');
  assert.equal(byPath.get('new-name.js').status, 'renamed');
  assert.equal(byPath.get('new-name.js').oldPath, 'old-name.js');
  assert.equal(stats.files, 3);
  assert.equal(stats.addedLines, 2);
  assert.equal(stats.removedLines, 1);
});

test('parseDiff maps new-file line numbers and review units', () => {
  const { byPath, units } = parseDiff(GIT_DIFF);
  const added = byPath.get('new.txt');
  assert.deepEqual([...added.newLines.keys()], [1, 2]);
  assert.equal(added.newLines.get(2).text, 'world');
  assert.equal(lineInDiff({ byPath }, 'new.txt', 2), true);
  assert.equal(lineInDiff({ byPath }, 'new.txt', 3), false);
  const unit = units.find((u) => u.file === 'new.txt');
  assert.deepEqual(
    { startLine: unit.startLine, endLine: unit.endLine, addedCount: unit.addedCount },
    { startLine: 1, endLine: 2, addedCount: 2 },
  );
});

test('fileNewLines flags the gap between hunks', () => {
  const diff = [
    'diff --git a/a.js b/a.js',
    '--- a/a.js',
    '+++ b/a.js',
    '@@ -1,2 +1,2 @@',
    ' one',
    '+two',
    '@@ -10,2 +10,2 @@',
    ' ten',
    '+eleven',
    '',
  ].join('\n');
  const lines = fileNewLines(parseDiff(diff), 'a.js');
  assert.deepEqual(
    lines.map((l) => [l.newNo, l.gap]),
    [[1, false], [2, false], [10, true], [11, false]],
  );
});

test('parseDiff: a plain unified diff (no git header) still yields a file', () => {
  const { files } = parseDiff(['--- a/x.ts', '+++ b/x.ts', '@@ -1 +1 @@', '-old', '+new', ''].join('\n'));
  assert.equal(files.length, 1);
  assert.equal(files[0].path, 'x.ts');
  assert.equal(files[0].hunks[0].newStart, 1);
  assert.equal(files[0].hunks[0].newCount, 1);
});
