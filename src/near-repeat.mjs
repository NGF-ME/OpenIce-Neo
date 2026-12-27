// Is a new reply nearly one of the last ten texts, his or hers? Both sides are normalized like the verbatim check. It is a hit
// when the common stretches of at least 4 characters add up to 12 characters or more and cover two thirds
// of either side.
import { normalizeEchoText } from './reply-guards.mjs';

const MIN_STRETCH = 4, MIN_TOTAL = 12, SHARE = 2 / 3;

// How many texts to look back.
export const NEAR_REPEAT_LINES = 10;

// Longest common run between the unmasked characters of a and b. Ties: the earliest end in `a`, then in `b`.
function longestRun(a, maskA, b, maskB) {
  let best = 0, endA = 0, endB = 0;
  const prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let diag = 0;
    for (let j = 1; j <= b.length; j++) {
      const keep = prev[j];
      prev[j] = (!maskA[i - 1] && !maskB[j - 1] && a[i - 1] === b[j - 1]) ? diag + 1 : 0;
      if (prev[j] > best) { best = prev[j]; endA = i; endB = j; }
      diag = keep;
    }
  }
  return { len: best, endA, endB };
}

// Takes the longest common run, masks it on both sides, and repeats until only short ones are left.
function matchedChars(newText, oldText) {
  const a = [...normalizeEchoText(newText)], b = [...normalizeEchoText(oldText)];
  const maskA = new Array(a.length).fill(false), maskB = new Array(b.length).fill(false);
  let total = 0;
  for (;;) {
    const run = longestRun(a, maskA, b, maskB);
    if (run.len < MIN_STRETCH) break;
    total += run.len;
    for (let k = run.endA - run.len; k < run.endA; k++) maskA[k] = true;
    for (let k = run.endB - run.len; k < run.endB; k++) maskB[k] = true;
  }
  return { total, lenNew: a.length, lenOld: b.length };
}

// lines: the last texts of the conversation.
export function isNearRepeat(reply, lines) {
  return lines.some(old => {
    const m = matchedChars(reply, old);
    return m.total >= MIN_TOTAL && (m.total / m.lenNew >= SHARE || m.total / m.lenOld >= SHARE);
  });
}
