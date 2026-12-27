// The persona card, and everything that depends on what she is called.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const TEMPLATE = readFileSync(new URL('./prompts/persona.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

// Under this one name the card also states the character it continues and her full name.
const ORIGINAL = '小冰', ORIGINAL_FULL = '夏语冰';
const isOriginal = name => name === ORIGINAL;

export function renderPersona(name) {
  const original = isOriginal(name);
  const values = {
    name,
    full_name: original ? `（全名${ORIGINAL_FULL}，平时只叫${ORIGINAL}，问到全名才说）` : '',
    origin: original ? `延续早期微软${ORIGINAL}的性格底色，` : ''
  };
  return TEMPLATE.replace(/\{\{(\w+)\}\}/g, (_, key) => values[key]);
}

// Every name she answers to.
export const ownNames = name => isOriginal(name) ? [ORIGINAL, ORIGINAL_FULL] : [name];

// Under that name she also greets him differently in an empty chat.
export const greeting = name => isOriginal(name) ? ['在亿万人群中，我只属于你', '好久不见。'] : ['你可算来了', '先说好，我不负责一本正经。'];

// The picture of whoever has not been given one: a file in the directory of the pages. The original has her
// own where it is supplied; the source code comes without it.
export const DEFAULT_AVATAR = 'avatar.svg';
const ORIGINAL_AVATAR = 'avatar-classic.png';
export const builtInAvatar = (name, publicDir) => isOriginal(name) && existsSync(join(publicDir, ORIGINAL_AVATAR)) ? ORIGINAL_AVATAR : DEFAULT_AVATAR;

export const escapeRegExp = text => text.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');
