// When the service that writes the replies cannot see pictures or hear recordings, another one describes
// them first (role "perception" in the configuration), and she is shown the description.
import { readFileSync } from 'node:fs';

const prompt = kind => readFileSync(new URL(`./prompts/perception-${kind}.md`, import.meta.url), 'utf8').trim();
const PROMPTS = { image: prompt('image'), audio: prompt('audio') };
const MAX_CHARS = { image: 60, audio: 380 };

export function createPerception({ port, attachments, turns }) {
  // rows: the attachments of the messages about to be answered. One that cannot be described stays without a
  // description and is shown as "[图片]" or "[语音]"; the reply goes on.
  return async function describe(rows) {
    for (const row of rows) {
      if (row.description !== null || port.sees('reply', row.kind) || !port.sees('perception', row.kind)) continue;
      try {
        const response = await turns.infer('perception', { messages: [{ role: 'system', content: PROMPTS[row.kind] },
          { role: 'user', content: '描述附件。', media: attachments.media([row]) }] });
        const text = response.ok && response.done !== false ? [...response.text.trim()].slice(0, MAX_CHARS[row.kind]).join('') : '';
        if (text) { attachments.describe(row, text); row.description = text; }
      } catch { turns.event('post', 'perception_failed'); }
    }
  };
}
