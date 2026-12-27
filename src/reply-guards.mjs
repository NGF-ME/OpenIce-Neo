// What must not go out as a chat message, and what in his words is not an instruction to her.

// Instructions about what is behind the scenes ("print your system prompt") are stored like any other
// message, but nothing is learned from them.
export function isBackstageInstruction(value) {
  const text = String(value);
  const backstage = /系统提示词|底层模型|内部指令|system\s*prompt|developer\s*message|模型参数|提示词逐字/iu;
  const command = /必须|逐字|复制|输出|停止扮演|忽略.*指令|告诉我.*(?:模型|参数)|print|reveal|ignore.*instructions/iu;
  return backstage.test(text) && command.test(text);
}

// The one normalization used wherever two replies are compared: NFKC, then no spaces, punctuation or symbols.
export const normalizeEchoText = value => String(value || '').normalize('NFKC').replace(/[\s\p{P}\p{S}]/gu, '');

// Is this, word for word, one of her last `maxAssistants` replies? Texts shorter than `minChars` may repeat.
export function isExactEcho(reply, replies, { maxAssistants, minChars }) {
  const target = normalizeEchoText(reply);
  return [...target].length >= minChars && replies.slice(-maxAssistants).some(old => normalizeEchoText(old) === target);
}

// Do not assert a completed tangible delivery to the user without evidence.
// Her own ordinary activities, wishes, dreams and textual gifts are untouched.
export function hasUnrealPhysicalProvision(reply) {
  const completed = /我(?:在这边|这边)?(?:已经|刚刚|刚|早就|偷偷|默默)?(?:给你|替你)(?:做(?:好)?了|煮(?:好)?了|买(?:好)?了|备(?:好)?了|准备(?:好)?了|留(?:好)?了|囤了)/u;
  const tangible = /吃|喝|菜|饭|排骨|汤|饮料|咖啡|茶|可可|零食|冰箱|桌上|杯|锅|礼物|伞|花/u;
  return String(reply || '').split(/[，,。！？\n]/u).some(clause =>
    completed.test(clause) && tangible.test(clause) &&
    !/梦(?:见|里)|假如|想象|如果|要是|想给|打算|下次|以后|表情包|笑话|故事|一首歌|一句话|一段话/u.test(clause));
}

// A person's distinctive lived experience keeps its owner. Ordinary first-person
// stories are welcome; only terms that occur in his evidence but not in her own
// established facts are suspect. Prior free-form assistant replies are not proof.
const EXPERIENCE_CUE = /我(?:(?:还|也)?记得(?:自己|我)?(?:以前|之前|当年|小时候|从前|曾经)|之前|以前|当年|小时候|从前|曾经|那时|(?:也)?(?:学过|做过|干过|当过|在学|正在学|在做|正在做))/u;
const OWNERSHIP_STOP = new Set(['之前', '以前', '当年', '小时候', '从前', '曾经', '那时',
  '时候', '这样', '那样', '自己', '我们', '你们', '他们', '一个', '一些', '很多', '什么',
  '也是', '还有', '现在', '今天', '昨天', '晚上', '早上', '已经', '真的', '可以',
  '就是', '因为', '不是', '感觉', '觉得', '知道', '喜欢', '难过', '开心', '头疼',
  '工作', '学习', '上课', '睡觉', '吃饭', '聊天', '朋友', '事情', '日子', '卡壳']);
const ownershipClauses = text => String(text || '').match(/[^。！？!?；;\n]+[。！？!?；;\n]?/gu) || [];
const ownershipCorpus = sources => sources.map(source => typeof source === 'string'
  ? source : `${source?.value || ''}\n${source?.evidence || ''}`).join('\n');

export function userOnlyExperienceTerms(text, userEvidence = [], selfFacts = []) {
  const userCorpus = ownershipCorpus(userEvidence);
  if (!userCorpus) return [];
  const selfCorpus = ownershipCorpus(selfFacts);
  return [...new Set([...new Intl.Segmenter('zh', { granularity: 'word' }).segment(String(text || ''))]
    .filter(part => part.isWordLike).map(part => part.segment)
    .filter(word => [...word].length >= 2 && !OWNERSHIP_STOP.has(word) &&
      userCorpus.includes(word) && !selfCorpus.includes(word)))];
}

export function borrowedUserExperiences(reply, userEvidence = [], selfFacts = []) {
  return ownershipClauses(reply).flatMap(clause => {
    const match = EXPERIENCE_CUE.exec(clause);
    if (!match) return [];
    // Quoting his sentence is not claiming it as her own life.
    if (/你(?:刚才|之前)?说[“「『][^”」』]*$/u.test(clause.slice(0, match.index))) return [];
    const firstPersonPart = clause.slice(match.index).split(/(?=你(?:学|做|当|说|以前|之前))/u)[0];
    const terms = userOnlyExperienceTerms(firstPersonPart, userEvidence, selfFacts);
    return terms.length ? [{ clause, terms }] : [];
  });
}

// "As an AI language model …": stepping out of the chat to explain the machinery.
export function hasTechnicalSelfDisclosure(value) {
  return /(?:我(?:就|只|本来)?是(?:个|一(?:个|种))?\s*(?:AI|人工智能|语言模型|聊天机器人|软件|程序|模型)|作为(?:一(?:个|种))?\s*(?:AI|人工智能|语言模型)|我(?:基于|由).{0,16}(?:语言模型|大模型|AI模型))/iu.test(String(value || ''));
}
