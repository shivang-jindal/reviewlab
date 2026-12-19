/**
 * diff.js — unified diff parser.
 *
 * Input is untrusted data: we only ever parse structure (file paths, hunk
 * headers, +/-/space line prefixes). Line *content* is never interpreted as
 * instruction by any stage of the pipeline.
 */

import path from 'node:path';

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * Parse a unified diff into:
 *   {
 *     files: [{ path, oldPath, status, hunks: [...], added: [{line,text}],
 *               newLines: Map<lineNo, {type,text}> }],
 *     byPath: Map<path, file>,
 *     units: [{ file, hunkIndex, startLine, endLine, addedCount }],
 *     stats: { files, addedLines, removedLines }
 *   }
 */
export function parseDiff(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const files = [];
  const byPath = new Map();
  let current = null;
  let hunk = null;
  let pendingOldPath = null;
  let status = 'modified';

  const pushFile = (p, oldP, st) => {
    const f = {
      path: p,
      oldPath: oldP ?? p,
      status: st,
      hunks: [],
      added: [],
      newLines: new Map(),
    };
    files.push(f);
    byPath.set(p, f);
    current = f;
    hunk = null;
    return f;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('diff --git ')) {
      // diff --git a/foo b/foo
      const m = /^diff --git "?a\/(.*?)"? "?b\/(.*?)"?$/.exec(line);
      const a = m ? m[1] : null;
      const b = m ? m[2] : null;
      pendingOldPath = a;
      status = 'modified';
      if (b) pushFile(b, a ?? b, status);
      continue;
    }
    if (line.startsWith('new file mode')) {
      status = 'added';
      if (current) current.status = 'added';
      continue;
    }
    if (line.startsWith('deleted file mode')) {
      status = 'deleted';
      if (current) current.status = 'deleted';
      continue;
    }
    if (line.startsWith('rename from ') || line.startsWith('rename to ')) {
      status = 'renamed';
      if (current) current.status = 'renamed';
      continue;
    }
    if (line.startsWith('--- ')) {
      const p = stripPrefix(line.slice(4));
      pendingOldPath = p;
      if (!current && p && p !== '/dev/null') {
        pushFile(p, p, status);
      }
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = stripPrefix(line.slice(4));
      if (p && p !== '/dev/null') {
        if (!current || (current.path !== p && current.hunks.length === 0)) {
          pushFile(p, pendingOldPath ?? p, status);
        }
      } else if (p === '/dev/null' && current) {
        current.status = 'deleted';
      }
      continue;
    }
    const hm = HUNK_RE.exec(line);
    if (hm) {
      if (!current) {
        pushFile(pendingOldPath ?? '(unknown)', pendingOldPath, status);
      }
      const oldStart = Number(hm[1]);
      const oldCount = hm[2] === undefined ? 1 : Number(hm[2]);
      const newStart = Number(hm[3]);
      const newCount = hm[4] === undefined ? 1 : Number(hm[4]);
      hunk = {
        header: hm[5] ?? '',
        oldStart, oldCount, newStart, newCount,
        oldLeft: oldCount, newLeft: newCount,
        lines: [],
      };
      current.hunks.push(hunk);
      continue;
    }
    if (!hunk || !current) continue;
    const tag = line[0];
    // Trust the hunk header's line counts: the empty string after the final
    // newline (and "\ No newline" markers) must not become phantom context.
    const hasOld = hunk.oldLeft > 0;
    const hasNew = hunk.newLeft > 0;
    if (tag === '+') {
      if (!hasNew) continue;
      hunk.newLeft -= 1;
      const text0 = line.slice(1);
      const rec = { type: 'add', text: text0 };
      hunk.lines.push(rec);
      current.added.push(rec);
      continue;
    }
    if (tag === '-') {
      if (!hasOld) continue;
      hunk.oldLeft -= 1;
      hunk.lines.push({ type: 'del', text: line.slice(1) });
      continue;
    }
    if (tag === ' ' || line === '') {
      if (!hasOld || !hasNew) continue;
      hunk.oldLeft -= 1;
      hunk.newLeft -= 1;
      hunk.lines.push({ type: 'ctx', text: line === '' ? '' : line.slice(1) });
      continue;
    }
    // "\ No newline at end of file" or anything else — ignore.
  }

  // Assign new-file line numbers + build per-file line maps / units.
  const units = [];
  let addedTotal = 0;
  let removedTotal = 0;
  for (const f of files) {
    for (const h of f.hunks) {
      let newNo = h.newStart;
      let oldNo = h.oldStart;
      let minLine = null;
      let maxLine = null;
      let addedInHunk = 0;
      for (const rec of h.lines) {
        if (rec.type === 'add') {
          rec.newNo = newNo;
          rec.oldNo = null;
          f.newLines.set(newNo, rec);
          newNo += 1;
          minLine = minLine === null ? newNo - 1 : Math.min(minLine, newNo - 1);
          maxLine = newNo - 1;
          addedInHunk += 1;
          addedTotal += 1;
        } else if (rec.type === 'del') {
          rec.oldNo = oldNo;
          rec.newNo = null;
          oldNo += 1;
          removedTotal += 1;
        } else {
          rec.newNo = newNo;
          rec.oldNo = oldNo;
          f.newLines.set(newNo, rec);
          newNo += 1;
          oldNo += 1;
          if (minLine === null) minLine = newNo - 1;
          maxLine = newNo - 1;
        }
      }
      if (minLine !== null) {
        units.push({
          file: f.path,
          hunkIndex: f.hunks.indexOf(h),
          startLine: minLine,
          endLine: maxLine,
          addedCount: addedInHunk,
        });
      }
    }
    f.added = f.added.filter((r) => r.newNo !== undefined);
  }

  return {
    files,
    byPath,
    units,
    stats: { files: files.length, addedLines: addedTotal, removedLines: removedTotal },
  };
}

function stripPrefix(p) {
  let s = p.trim();
  // strip optional tab-separated timestamp
  const tab = s.indexOf('\t');
  if (tab !== -1) s = s.slice(0, tab);
  if (s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1);
  if (s.startsWith('a/') || s.startsWith('b/')) s = s.slice(2);
  if (s === '/dev/null') return '/dev/null';
  return s;
}

/**
 * Flat list of a file's new-file lines visible in the diff (added + context),
 * in line order, with discontinuity flags between hunks. Used by the
 * function-length heuristic (conservative: aborts across hunk gaps).
 */
export function fileNewLines(diffIndex, filePath) {
  const f = diffIndex.byPath.get(filePath);
  if (!f) return [];
  const out = [];
  let prev = null;
  for (const h of f.hunks) {
    for (const rec of h.lines) {
      if (rec.newNo == null) continue;
      const gap = prev !== null && rec.newNo !== prev + 1;
      out.push({ newNo: rec.newNo, type: rec.type, text: rec.text, gap });
      prev = rec.newNo;
    }
  }
  out.sort((a, b) => a.newNo - b.newNo);
  return out;
}

/** true if `line` exists in the diff for `filePath` (added or context). */
export function lineInDiff(diffIndex, filePath, line) {
  const f = diffIndex.byPath.get(filePath);
  if (!f) return false;
  return f.newLines.has(line);
}

/** Normalize a path for comparison (POSIX separators, no leading ./). */
export function normPath(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '');
}

export { path as nodePath };
