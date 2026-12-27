// He points at something the two of them talked about ("你上次说的那家店"), and nothing she can see matches
// it. Decided before generating, without a model call.
//
//   isPastReference(user)                   is he pointing at something they said to each other?
//   pastReferenceContentWords(user)         what is he pointing at?
//   evaluatePastReference({ user, corpus }) does any of it appear in what she can see?
//
// Who did the saying matters: "you" (she said, recommended, promised it), "we", or his own words together
// with a question whether she remembers. Quoting somebody else (his mother, a colleague) never counts.
// The words are taken only from the thing pointed at, right after the speech act: in "你上次提到的那部剧，我追完了"
// that is 剧, not 追完. A single character at the head of that phrase is kept.
const TIME_MARKERS = ['之前', '以前', '上次', '上回', '那天', '那次', '那回', '当时', '昨天', '前天', '前几天', '早些时候',
  '昨晚', '前晚', '今早', '上周', '上个月', '前阵子', '前些天', '那晚'];
const HYPOTHETICAL = /(如果|要是|假如|万一|倘若)/u;
// A speech act: pointing at something that was said, promised, recommended, mentioned or chatted about.
const ANCHOR_SOURCE = '(说过|说的|说好|答应过|答应|推荐过|推荐的|推荐|讲过|讲的|提过|提到的|提过的|提到|聊过|聊到的|聊的|聊到|发过|问过|告诉过我|跟我说过)';
// Perfective forms ("你不是说过…", "你跟我说过…") refer back without needing any time word.
const PERFECTIVE = /(说过|答应过|提过|讲过|说好过|说好|推荐过|发过|问过)/u;
const TIME = new RegExp(`(${TIME_MARKERS.join('|')})`, 'u');
const REMEMBER = /(记得|还记得|记不记得)/u;
// Trailing bits between the subject and the speech act ("你【昨天】说的", "我【不是】说过").
const BEFORE_TRIM = /(之前|以前|上次|上回|那天|那次|那回|当时|昨天|前天|前几天|早些时候|昨晚|前晚|今早|上周|上个月|前阵子|前些天|那晚|不是|还|也|又|就|都|已经|刚刚|刚|跟|和|对|给|向|把|被|让)$/u;
const PUNCT = /[，。！？、；：,.!?;:\s"'“”‘’()（）]/gu;
const PRONOUN_CHAR = /[你我他她它们咱您]/u;
// In the noun-phrase position a pronoun ends the phrase; in a clause it is simply skipped.
const NOUN_PHRASE_END = /[，。！？、；：,.!?;:你我他她它们咱您]/u;
const CLAUSE_END = /[，。！？、；：,.!?;:]/u;
// Leading "this/that + measure word" ("那个同事", "那部剧", "那首歌").
const LEADING_DEICTIC = /^(这|那)(个|部|家|首|本|只|场|次|件|位|种|些|条|张|台|把|支|句|段|篇|章|款|辆|间|所|份|名|匹|棵|朵|颗|块|片|层|组|套|副|幅|盏|顶|扇|座|道|门|项|笔|起|桩|单|封|页|版|期|届|任|步|声|回|遍|顿|番|阵|群|批|串|堆|束|包|袋|箱|盒|瓶|盘|碗|杯|壶|身|则|通)/u;

// Words that are never the referent: person/deictic pronouns, time words, generic nouns, question
// words, the trigger expressions themselves, light verbs from the trigger frame, and obvious fragments.
const STOP = new Set([
  '你', '妳', '您', '我', '他', '她', '它', '我们', '你们', '他们', '她们', '咱们', '咱俩', '大家',
  '这个', '那个', '这些', '那些', '这件', '那件', '这部', '那部', '这家', '那家', '这位', '那位',
  '这样', '那样', '这里', '那里', '这种', '那种', '一次', '一下', '一个', '一直', '那只', '那把', '那首', '那本',
  '之前', '以前', '上次', '上回', '那天', '那次', '那回', '当时', '昨天', '前天', '前几天', '早些时候',
  '昨晚', '前晚', '今早', '上周', '上个月', '前阵子', '前些天', '那晚',
  '现在', '今天', '明天', '后天', '以后', '后来', '刚才', '刚刚', '时候', '时间', '有时', '最近', '几天',
  '事', '事情', '东西', '问题', '地方', '方面', '什么', '怎么', '怎么样', '怎么办', '为什么',
  '哪个', '哪些', '哪儿', '哪里', '多少', '多久', '有没有', '是不是', '对不对', '好不好',
  '吗', '呢', '吧', '嘛', '呀', '啊', '哦', '嗯', '哈',
  '说过', '说的', '说好', '说话', '说了', '说', '讲过', '讲的', '讲', '提到', '提过', '提到的', '提的', '提',
  '聊过', '聊到', '聊的', '聊', '推荐过', '推荐的', '推荐', '答应过', '答应', '告诉', '跟我说', '跟你',
  '给我', '对你', '问你', '问过', '发过', '记得', '还记得', '记不记得', '忘记', '忘了', '知道', '觉得',
  '考虑', '打算', '想好', '看过', '看了', '听说', '说不定', '不是', '我想', '好了', '你也', '你了',
  // Obvious fragments; leaving one out only means that a real gap goes unnoticed.
  '来着', '好的', '出来', '过的', '还去', '我看', '下载', '陪', '叫', '让', '回头',
  '的', '了', '着', '过', '得', '地', '是', '不', '没', '没有', '还', '就', '都', '也', '很', '太', '真',
  '又', '再', '把', '被', '给', '和', '跟', '对', '从', '在', '有', '会', '能', '要', '想',
  '看', '听', '去', '来', '那', '这'
]);

function segmentWords(text) {
  return [...new Intl.Segmenter('zh', { granularity: 'word' }).segment(String(text ?? ''))]
    .filter(part => part.isWordLike)
    .map(part => part.segment);
}

function anchorMatches(text) { return [...text.matchAll(new RegExp(ANCHOR_SOURCE, 'gu'))]; }
const carriesDe = (text, match) => /的$/u.test(match[1]) || text[match.index + match[1].length] === '的';

// Who is the subject of the speech act at `index`? 'you' | 'we' | 'me' | 'third' | 'none'.
function subjectBefore(text, index) {
  let before = text.slice(0, index).replace(PUNCT, '');
  const trim = value => { let out = value; for (;;) { const m = out.match(BEFORE_TRIM); if (!m) break; out = out.slice(0, out.length - m[0].length); } return out; };
  before = trim(before);
  // "你上次【跟同事】说的" — the noun right before the speech act is the person he told, not the
  // subject. Drop one such prepositional phrase and look again.
  const pp = before.match(/(跟|和|对|给|向|与)[\u4e00-\u9fa5]{1,4}$/u);
  if (pp) { const head = trim(before.slice(0, before.length - pp[0].length)); if (head) before = head; }
  if (!before) return 'none';
  if (/(我们|咱们|咱俩)$/u.test(before)) return 'we';
  if (/(你们|你|妳|您)$/u.test(before)) return 'you';
  if (/(他们|她们|他|她|人家|别人|大家)$/u.test(before)) return 'third';
  if (/我$/u.test(before)) return 'me';
  // Any other noun right before the speech act is somebody else talking (我妈 / 同事 / 医生 / 朋友 …).
  return 'third';
}

// Is he pointing at something the two of them talked about?
function isPastReference(user) {
  const text = String(user ?? '');
  if (!text) return false;
  if (HYPOTHETICAL.test(text)) return false;      // "如果你昨天说了不该说的话怎么办" is a hypothesis
  const past = TIME.test(text);
  const remember = REMEMBER.test(text);
  for (const match of anchorMatches(text)) {
    const subject = subjectBefore(text, match.index);
    if (subject === 'we') return true;                                        // 我们说好 / 咱们聊过
    if (subject === 'you' && (past || PERFECTIVE.test(match[1]))) return true; // 你说的 / 你不是说过
    if (subject === 'me' && remember) return true;                            // 记得我说过…
    if (subject === 'none' && past) return true;                              // 那天说的事（隐含“我们”）
    // subject === 'third', or 'me' without a remember-question → no
  }
  return false;
}

// The stretch of text right after the anchor that names the thing he means.
// Returns { text, nounPhrase } or null when there is no anchor.
function referenceRegion(text) {
  const matches = anchorMatches(text);
  if (!matches.length) return null;
  const withDe = matches.filter(match => carriesDe(text, match));
  const chosen = withDe.length ? withDe[withDe.length - 1] : matches[matches.length - 1];
  const nounPhrase = carriesDe(text, chosen);
  let start = chosen.index + chosen[1].length;
  if (text[start] === '的') start += 1;   // the anchor may itself end in 的 already
  const raw = text.slice(start);
  const cut = raw.search(nounPhrase ? NOUN_PHRASE_END : CLAUSE_END);
  return { text: cut >= 0 ? raw.slice(0, cut) : raw, nounPhrase };
}

// The content words of the thing he means. Nothing from the rest of the sentence.
function pastReferenceContentWords(user) {
  const text = String(user ?? '');
  const region = referenceRegion(text);
  if (!region) return [];
  const body = region.nounPhrase ? region.text.replace(LEADING_DEICTIC, '') : region.text;
  const out = [];
  segmentWords(body).forEach((word, index) => {
    if (out.length >= 3) return;
    if (PRONOUN_CHAR.test([...word][0] ?? '')) return;          // 我看 / 你也 … are not the referent
    if (index === 0 && region.nounPhrase) {
      // 名词短语的第一个词是中心词，单字也保留（泛指词除外）
      if (!STOP.has(word)) out.push(word);
      return;
    }
    if ([...word].length < 2) return;
    if (STOP.has(word)) return;
    if (out.includes(word)) return;
    out.push(word);
  });
  return out;
}

function pastReferenceTerms(user) {
  if (!isPastReference(user)) return { trigger: false, terms: [] };
  return { trigger: true, terms: pastReferenceContentWords(user) };
}

// A term of 3+ characters counts as found when ANY two adjacent characters of it appear in the corpus
// ("那首歌" matches "一首歌"); single characters and 2-character terms need the substring itself.
// Relaxed on purpose: never let her deny something they did talk about.
function termFoundIn(term, haystack) {
  if (!term || !haystack) return false;
  if (haystack.includes(term)) return true;
  const chars = [...term];
  if (chars.length < 3) return false;
  for (let i = 0; i + 2 <= chars.length; i++) {
    if (haystack.includes(chars.slice(i, i + 2).join(''))) return true;
  }
  return false;
}

// Does any of those words appear in what she can see right now? `corpus` is a list of strings.
export function evaluatePastReference({ user, corpus }) {
  const { trigger, terms } = pastReferenceTerms(user);
  if (!trigger || !terms.length) return { missing: false, terms };
  const haystack = corpus.filter(Boolean).join('\n');
  return { missing: !terms.some(term => termFoundIn(term, haystack)), terms };
}
