// From what the model wrote to what is sent.
import { escapeRegExp, ownNames } from './persona.mjs';

// Stage directions in brackets, Markdown marks and extra spaces do not belong in a chat message.
function plainText(value) {
  let asideDepth = 0;
  let aside = '';
  let hasText = false;
  let space = false;
  const stageAside = /^(?:别过头|转过头|歪头|偏头|低声|轻声|小声|叹气|沉默|微笑|苦笑|皱眉|抱住|搂住|递上|端上|突然意识到|轻轻(?:搂|抱|拍|握|摸)|看着你|抬头|点头|摇头|捂脸|停顿|欲言又止|摸了摸)/u;
  let text = '';
  const append = char => {
    if (/[*_`]/u.test(char)) return;
    if (char === '#' && !hasText) return;
    if (/\s/u.test(char)) { space = hasText; return; }
    if (space) { text += ' '; space = false; }
    text += char;
    hasText = true;
  };
  for (const char of value) {
    if (asideDepth) {
      aside += char;
      if (char === '（' || char === '(') asideDepth++;
      else if (char === '）' || char === ')') asideDepth--;
      if (!asideDepth) {
        const inner = aside.slice(1, -1).replace(/[（）()]/gu, '').trim();
        if (!stageAside.test(inner)) for (const saved of aside) append(saved);
        aside = '';
      }
      continue;
    }
    if (char === '（' || char === '(') { asideDepth = 1; aside = char; continue; }
    append(char);
  }
  return text;
}

// Models like to start with the name of the character they speak for ("名字：…"); that prefix is removed.
export function createReplyCleaner(name) {
  const names = ownNames(name).flatMap(own => [own, plainText(own)]).filter(Boolean).map(escapeRegExp);
  const prefix = new RegExp(`^(?:${[...new Set(names)].join('|')})\\s*[：:]\\s*`, 'u');
  return value => plainText(String(value || '').replace(/<think>[\s\S]*?<\/think>/gi, '')).trim()
    .replace(prefix, '')
    .replace(/^(?:叹气|歪头|偏头|微笑|苦笑|皱眉|捂脸|停顿|沉默)\s+(?=\S)/u, '').trim();
}

// The window shows times in front of his messages; when she copies that habit, the time is taken off again.
const leadingTime = /^\s*(?:[\[［【(（]\s*(?:[01]?\d|2[0-3])[:：][0-5]\d(?:[:：][0-5]\d)?\s*[\]］】)）]|(?:[01]?\d|2[0-3])[:：][0-5]\d(?=\s|$))\s*/u;
export function stripLeadingTime(value) {
  let text = String(value ?? ''), count = 0;
  for (;;) { const match = text.match(leadingTime); if (!match) break; text = text.slice(match[0].length); count++; }
  return { text, count };
}
