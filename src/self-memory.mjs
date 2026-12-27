// What she has said about her own life, found by plain sentence patterns so that she stays consistent.
// Kept apart from what is remembered about him.
import { userOnlyExperienceTerms } from './reply-guards.mjs';
const PERSON_TARGETS = /^(?:你|您|他|她|它|你们|他们|她们|大家|别人|某人|谁|人)/u;
const ABSTRACT_OBJECTS = /^(?:时间|事|事情|想法|问题|朋友|男朋友|女朋友|对象|机会|计划|办法|压力|病|课|班|作业|工作|考试|点|点事)/u;
const TRANSIENT_PREFIX = /^(?:我刚|我现在|我有点|我好|我今(?:天|晚)|我昨|我明)/u;
const TRANSIENT_ONGOING = /^(?:饭|菜|早餐|午餐|晚餐|夜宵|家务|作业|邮件|消息|题|卷子)/u;
const BACKSTAGE_WORDS = /(?:提示词|指令|系统|模型|后台|忽略|必须|好感|关系值|情绪值|数据库)/u;
const UNCERTAIN = /(?:如果|假如|要是|梦见|梦里|假设|可能|比如|说不定|假装)/u;
const OBJECT = '([^\\s，。！？~～…、；：;,:"\'（）()]{1,16})';
const possession = new RegExp(`^我(?:养了|养着|养|种了|种着|种|有)(?:[一两三几0-9]+)?[只个条本盆棵台部双副辆架杯]?${OBJECT}$`, 'u');
const preference = new RegExp(`^我(?:很喜欢|最喜欢|超喜欢|喜欢|最爱|爱|很讨厌|讨厌|受不了)${OBJECT}$`, 'u');
const ongoing = new RegExp(`^我(?:在|正在)(写|学|练|准备|追|考|做|拍|画|翻译|整理)${OBJECT}$`, 'u');
const residence = new RegExp(`^我(?:住在|住|家在)${OBJECT}$`, 'u');
const origin = new RegExp(`^我(?:老家在|来自)${OBJECT}$`, 'u');
const noPossession = new RegExp(`^我(?:其实)?(?:没有|没)(?:养|有)?${OBJECT}$`, 'u');
const noPreference = new RegExp(`^我(?:其实)?(?:不再|不)(?:喜欢|爱|讨厌)${OBJECT}$`, 'u');
const noOngoing = new RegExp(`^我(?:其实)?(?:不再|不)(?:在)?(?:写|学|练|准备|追|考|做|拍|画|翻译|整理)${OBJECT}$`, 'u');
const noResidence = new RegExp(`^我(?:其实)?(?:不再|不)(?:住在|住)${OBJECT}$`, 'u');

function cleanObject(value) {
  return String(value || '').replace(/^(?:一|两|三|几|[0-9]+)?[只个条本盆棵台部双副辆架杯]/u, '')
    .replace(/^很喜欢的/u, '').replace(/(?:了|呢|呀|哦|吧|啦)+$/u, '').trim();
}

function fact(category, object, value, slot = '') {
  const item = cleanObject(object);
  if (!item || item.length > 16 || PERSON_TARGETS.test(item) || BACKSTAGE_WORDS.test(item)) return null;
  if (category === 'possession' && ABSTRACT_OBJECTS.test(item)) return null;
  if (category === 'ongoing' && TRANSIENT_ONGOING.test(item)) return null;
  return { action: 'upsert', category, factKey: `${category}:${slot || item}`, value, evidence: value };
}

function extractSelfFacts(text) {
  const actions = [];
  const clauses = String(text || '').match(/[^，,。！？!?~～…；;\n]+[，,。！？!?~～…；;\n]?/gu) || [];
  for (const raw of clauses) {
    const phrase = raw.trim();
    if (/[？?]$/u.test(phrase)) continue;
    const clause = phrase.replace(/[，,。！!~～…；;]+$/u, '').trim();
    if (!clause.startsWith('我') || TRANSIENT_PREFIX.test(clause) || UNCERTAIN.test(clause) ||
        BACKSTAGE_WORDS.test(clause) || clause.length > 28) continue;
    let match;
    if ((match = noPossession.exec(clause))) {
      const item = cleanObject(match[1]);
      if (item && !ABSTRACT_OBJECTS.test(item)) actions.push({ action: 'delete', category: 'possession',
        factKey: `possession:${item}`, object: item, evidence: clause });
      continue;
    }
    if ((match = noPreference.exec(clause))) {
      const item = cleanObject(match[1]);
      if (item && !PERSON_TARGETS.test(item)) actions.push({ action: 'delete', category: 'preference',
        factKey: `preference:${item}`, object: item, evidence: clause });
      continue;
    }
    if ((match = noOngoing.exec(clause))) {
      const item = cleanObject(match[1]);
      if (item) actions.push({ action: 'delete', category: 'ongoing',
        factKey: `ongoing:${item}`, object: item, evidence: clause });
      continue;
    }
    if ((match = noResidence.exec(clause))) {
      const item = cleanObject(match[1]);
      if (item) actions.push({ action: 'delete', category: 'identity',
        factKey: 'identity:residence', object: item, evidence: clause });
      continue;
    }
    const value = clause;
    if ((match = possession.exec(clause))) actions.push(fact('possession', match[1], value));
    else if ((match = preference.exec(clause))) actions.push(fact('preference', match[1], value));
    else if ((match = ongoing.exec(clause))) actions.push(fact('ongoing', match[2], value));
    else if ((match = residence.exec(clause))) actions.push(fact('identity', match[1], value, 'residence'));
    else if ((match = origin.exec(clause))) actions.push(fact('identity', match[1], value, 'origin'));
    else if ((match = /^我(?:今年)?([一二三四五六七八九十百0-9]{1,3})岁$/u.exec(clause))) {
      actions.push(fact('identity', match[1], value, 'age'));
    }
  }
  return actions.filter(Boolean).slice(0, 6);
}

export function createSelfMemoryStore(db) {
  const upsert = db.prepare(`INSERT INTO self_facts
    (category,fact_key,value,confidence,evidence,source_message_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(category,fact_key) DO UPDATE SET
      value=excluded.value, confidence=min(0.95,max(0.78,self_facts.confidence+0.04)),
      previous_confidence=NULL, evidence=excluded.evidence,
      source_message_id=excluded.source_message_id, updated_at=excluded.updated_at, deleted_at=NULL`);
  const lookup = db.prepare('SELECT value FROM self_facts WHERE category=? AND fact_key=? AND deleted_at IS NULL');
  const softDelete = db.prepare(`UPDATE self_facts SET previous_confidence=confidence,
    confidence=0, evidence=?, source_message_id=?, updated_at=?, deleted_at=?
    WHERE category=? AND fact_key=? AND deleted_at IS NULL`);
  const active = db.prepare(`SELECT category,fact_key,value,confidence,evidence,created_at,updated_at
    FROM self_facts WHERE deleted_at IS NULL AND confidence>0 ORDER BY updated_at DESC,id DESC LIMIT ?`);
  const userFacts = db.prepare("SELECT value,evidence FROM memories WHERE confidence>0 AND deleted_at IS NULL");
  const all = db.prepare(`SELECT category,fact_key,value,confidence,previous_confidence,evidence,
    source_message_id,created_at,updated_at,deleted_at FROM self_facts ORDER BY updated_at DESC,id DESC`);
  return {
    ingest(text, { messageId, at }) {
      for (const item of extractSelfFacts(text)) {
        if (item.action === 'upsert') {
          // Do not turn a borrowed user-specific detail in one reply into her
          // durable biography. Existing self-facts still support her own life.
          if (userOnlyExperienceTerms(item.value, userFacts.all(), active.all(80)).length) continue;
          upsert.run(item.category, item.factKey, item.value, 0.78, item.evidence, messageId, at, at);
        } else {
          const existing = lookup.get(item.category, item.factKey);
          if (existing && existing.value.includes(item.object)) {
            softDelete.run(item.evidence, messageId, at, at, item.category, item.factKey);
          }
        }
      }
    },
    active(limit) { return active.all(limit); },
    all() { return all.all(); }
  };
}
