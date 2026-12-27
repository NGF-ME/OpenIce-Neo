// The setup page. Everything typed in stays in the form until the last step sends it all at once; keys
// and tokens are never put into the browser's storage by this page, except the access token after
// setup has succeeded, where the chat pages expect it.
const $ = selector => document.querySelector(selector);
const CODE = 'openice-setup-code';      // this tab only, so that a reload does not lose the page
const TOKEN = 'openice-token';
const STEPS = [1, 2, 3, 4, 5, 6], AVATAR = 4;
let code = '', context = null, step = 1, busy = false, failures = 0;
let avatar;                              // undefined: unchanged, null: built-in, string: base64 of a new one
let person = null;                       // what the server says about the name: see /api/setup/name
let tested = null;                       // the service part that last passed (or was waved through)
let skipped = false;

// Where each value the server may complain about is entered.
const FIELDS = {
  service: [2, null, '#serviceError'], base_url: [2, '#baseUrl', '#baseUrlError'], lan: [2, '#lan', '#baseUrlError'], model: [2, () => type() === 'gemini' ? '#geminiModel' : '#customModel'],
  api_key: [2, '#apiKey', '#apiKeyError'], context_tokens: [2, '#contextTokens', '#contextTokensError'], web_search: [2, '#webSearch', '#webSearchError'],
  persona_name: [3, '#personaName', '#personaNameError'], avatar: [AVATAR, '#pickAvatar', '#avatarError'],
  timezone: [5, '#timezone', '#timezoneError'], access_token: [5, '#accessToken', '#accessTokenError'], diary: [5, '#diary', '#diaryError'], neglect: [5, '#neglect', '#neglectError'],
  consent: [6, '#agree', '#consentError']
};
function place(field) {
  const [at, input, error] = FIELDS[field] ?? FIELDS.service;
  const target = typeof input === 'function' ? input() : input;
  return { step: at, input: target && $(target), error: $(error ?? `${target}Error`) };
}

// --- talking to the setup service ---

async function call(path, body) {
  const options = { headers: { 'X-Setup-Code': code } };
  if (body !== undefined) {
    options.method = 'POST';
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  let response;
  try { response = await fetch(path, options); }
  catch { throw Object.assign(new Error('连不上程序。请看看终端里它是不是还在运行，然后再试一次。'), { offline: true }); }
  const answer = await response.json().catch(() => ({}));
  if (response.ok) return answer;
  throw Object.assign(new Error(answer.message || `出错了（${response.status}）`), { status: response.status, answer });
}

function banner(text) {
  $('#banner').textContent = text;
  $('#banner').hidden = !text;
  if (text) $('#body').scrollTop = 0;
}

// --- errors next to the input they belong to ---

function setError(field, message) {
  const { input, error } = place(field);
  error.textContent = message;
  if (input) input.setAttribute('aria-invalid', String(Boolean(message)));
}
function clearErrors() {
  for (const field of Object.keys(FIELDS)) setError(field, '');
  $('#geminiModelError').textContent = '';
  $('#customModelError').textContent = '';
}
function showFields(fields) {
  clearErrors();
  const names = Object.keys(fields);
  for (const name of names) setError(name, fields[name]);
  const first = names.map(place).sort((a, b) => a.step - b.step)[0];
  if (!first) return;
  if (first.step !== step) show(first.step);
  first.input?.closest('details')?.setAttribute('open', '');
  (first.input ?? first.error).focus?.();
}

// --- the model service ---

const type = () => $('input[name="service"]:checked')?.value ?? '';
const searchShown = () => type() === 'gemini' || (type() === 'kept' && context.service.can_search);

function service() {
  const key = $('#apiKey').value.trim();
  if (type() === 'gemini') return { type: 'gemini', model: $('#geminiModel').value, ...(key ? { api_key: key } : {}) };
  if (type() === 'custom') {
    return { type: 'custom', base_url: $('#baseUrl').value, model: $('#customModel').value, context_tokens: Number($('#contextTokens').value || NaN),
      lan: !$('#lanRow').hidden && $('#lan').checked, ...(key ? { api_key: key } : {}) };
  }
  return undefined;
}
const servicePart = () => ({ service: service(), ...(searchShown() ? { web_search: $('#webSearch').checked } : {}) });
const untouched = () => type() === 'kept' && (!searchShown() || $('#webSearch').checked === context.service.web_search);

// Where chats will go, as an address to agree to; '' while it cannot be told.
function addresses() {
  if (type() === 'gemini') return [context.gemini.address];
  if (type() === 'kept') return context.service.addresses;
  try { return [new URL($('#baseUrl').value.trim()).origin]; } catch { return []; }
}
const isLocal = address => { try { return /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(new URL(address).hostname); } catch { return false; } };
const remote = () => addresses().filter(address => !isLocal(address));

function paintService() {
  const kind = type(), stored = context.service?.has_key && context.service.type === kind;
  $('#geminiFields').hidden = kind !== 'gemini';
  $('#customFields').hidden = kind !== 'custom';
  $('#keyRow').hidden = kind !== 'gemini' && kind !== 'custom';
  $('#contextRow').hidden = kind !== 'custom';
  $('#keyOptional').hidden = kind !== 'custom';
  $('#advanced').hidden = !searchShown();
  $('#geminiModelRow').hidden = kind !== 'gemini';
  $('#testBox').hidden = !kind;
  $('#apiKeyHint').textContent = stored ? '已经保存过密钥。留空表示继续用原来的（换了地址就要重新填）。' : '只保存在这台机器上，不会显示在别处。';
  let named = false;
  try { const url = new URL($('#baseUrl').value.trim()); named = url.protocol === 'http:' && !isLocal(url.origin); } catch { /* not an address yet */ }
  $('#lanRow').hidden = !named;
}

function changedService() {
  tested = null;
  skipped = false;
  $('#testResult').replaceChildren();
  $('#skipTest').hidden = true;
  paintService();
}

const line = (tag, text, className) => { const el = document.createElement(tag); el.textContent = text; if (className) el.className = className; return el; };

function showTest(result) {
  const lines = [];
  for (const part of result.parts) {
    if (part.ok) lines.push(line('p', `✓ ${part.label}：可以用`, 'good'));
    else {
      lines.push(line('p', `✗ ${part.label}：${part.message}`, 'bad'));
      lines.push(line('p', part.next, 'hint'));
    }
  }
  if (result.web_search.reason) lines.push(line('p', result.web_search.reason, 'warn'));
  for (const warning of result.warnings) lines.push(line('p', warning, 'warn'));
  $('#testResult').replaceChildren(...lines);
  $('#skipTest').hidden = result.ok;
}

async function runTest() {
  if (busy) return false;
  clearErrors();
  setBusy(true);
  $('#skipTest').hidden = true;
  $('#testResult').replaceChildren(line('p', '正在测试，可能要等一两分钟…', 'hint'));
  try {
    const result = await call('/api/setup/test', servicePart());
    if (result.web_search.reason) $('#webSearch').checked = false;
    if (result.detected && type() === 'custom') $('#baseUrl').value = result.detected.base_url;
    showTest(result);
    tested = result.ok ? JSON.stringify(servicePart()) : null;
    return result.ok;
  } catch (error) {
    $('#testResult').replaceChildren();
    fail(error);
    return false;
  } finally { setBusy(false); }
}

function setBusy(value) {
  busy = value;
  for (const id of ['#next', '#back', '#testButton', '#skipTest', '#resume']) $(id).disabled = value;
  $('#setupForm').setAttribute('aria-busy', String(value));
}

function fail(error) {
  if (error.status === 401 || error.status === 429) return askCode(error.message);
  const { answer = {} } = error;
  if (answer.error === 'invalid') return showFields(answer.fields);
  if (answer.error === 'consent') return showFields({ consent: '需要先同意，才能把聊天内容发出去' });
  if (answer.error === 'test_failed') { show(2); return showTest(answer.result); }
  banner(error.message);
}

// --- name and avatar ---

// The server knows the rules for names. Under some there is no picture to choose; then none is kept from before either.
async function checkName() {
  setBusy(true);
  try { person = await call('/api/setup/name', { persona_name: $('#personaName').value }); }
  catch (error) { fail(error); return false; }
  finally { setBusy(false); }
  if (!person.asks_for_avatar) avatar = person.persona_name === context.persona_name ? undefined : null;
  paintPreview();
  return true;
}

function paintPreview() {
  const own = avatar === undefined ? context.has_avatar : avatar !== null;
  const src = !own ? person.built_in_avatar : avatar === undefined ? '/avatar' : `data:image/png;base64,${avatar}`;
  for (const image of document.querySelectorAll('[data-preview="avatar"]')) image.src = src;
  for (const text of document.querySelectorAll('[data-preview="name"]')) text.textContent = person.persona_name;
  $('#clearAvatar').hidden = !own;
}

async function pickAvatar(file) {
  setError('avatar', '');
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) return setError('avatar', '头像只支持 PNG、JPG、WebP 图片');
  if (file.size > context.limits.avatar_max_bytes) return setError('avatar', '头像不能超过 2 MB');
  let bitmap;
  try { bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { return setError('avatar', '这张图打不开，请换一张'); }
  // Redrawing it also drops what a camera wrote into the file, such as where it was taken.
  const side = Math.min(bitmap.width, bitmap.height), size = Math.min(512, side), canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  canvas.getContext('2d').drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
  bitmap.close?.();
  const url = canvas.toDataURL('image/png');
  avatar = url.slice(url.indexOf(',') + 1);
  paintPreview();
}

// --- time and token ---

function paintTime() {
  const zone = $('#timezone').value;
  try {
    const now = new Intl.DateTimeFormat('zh-CN', { timeZone: zone, month: 'long', day: 'numeric', weekday: 'long', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
    $('#timezoneHint').textContent = `那里现在是 ${now}。AI 靠它知道早晚和日期。`;
  } catch { $('#timezoneHint').textContent = ''; }
}

function fillTimezones(current) {
  const mine = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const chosen = current || mine;
  let names = [];
  try { names = Intl.supportedValuesOf('timeZone'); } catch { /* an older browser: only what is known */ }
  const list = [...new Set([...names, mine, chosen, 'UTC'])].filter(Boolean).sort();
  $('#timezone').replaceChildren(...list.map(name => { const option = line('option', name); option.value = name; return option; }));
  $('#timezone').value = chosen;
  paintTime();
}

// Leaving the field empty keeps a token that is there; without one it means doing without.
const withoutPassword = () => $('#dropToken').checked || (!$('#accessToken').value && context.password === 'off');
function paintPassword() {
  $('#noPassword').hidden = !withoutPassword();
  if (withoutPassword()) setError('access_token', '');
  $('#noPassword').textContent = context.no_password_risk;
}
function randomToken() {
  const letters = 'abcdefghijkmnpqrstuvwxyz23456789', bytes = crypto.getRandomValues(new Uint8Array(20));
  return [...bytes].map(byte => letters[byte % 32]).join('');
}
function showToken(on) {
  $('#accessToken').type = on ? 'text' : 'password';
  $('#showToken').textContent = on ? '隐藏' : '显示';
  $('#showToken').setAttribute('aria-pressed', String(on));
}

// --- the last step ---

function paintSummary() {
  const kinds = { gemini: 'Gemini', custom: '自己的 API', kept: '保持现在的服务' };
  const model = type() === 'gemini' ? $('#geminiModel').value.trim() : type() === 'custom' ? $('#customModel').value.trim() : context.service?.model;
  const token = withoutPassword() ? '不设' : $('#accessToken').value ? '已填写' : '沿用原来的';
  const rows = [['模型服务', kinds[type()]], ...(model ? [['模型', model]] : []), ['地址', addresses().join('、')],
    ...(searchShown() ? [['联网搜索（测试功能）', $('#webSearch').checked ? '打开' : '关闭']] : []), ['名字', $('#personaName').value.trim()],
    ['时区', $('#timezone').value], ['访问口令', token], ['日记', $('#diary').checked ? '每天写' : '不写'],
    ['冷落机制', `${$('#neglect').checked ? '开' : '关'}（${context.neglect_locked ? '不能更改' : '完成后不能再改'}）`]];
  $('#summary').replaceChildren(...rows.flatMap(([name, value]) => [line('dt', name), line('dd', value)]));
  $('#noPasswordAgain').hidden = !withoutPassword();
  $('#noPasswordAgain').textContent = context.no_password_risk;
  $('#newDomain').hidden = !context.new_domain;
  $('#newDomainName').textContent = context.new_domain ?? '';
  const targets = remote();
  $('#consentLocal').hidden = targets.length > 0;
  $('#consentRemote').hidden = !targets.length;
  $('#consentAddress').textContent = targets.join('、');
  const google = targets.includes(context.gemini.address);
  $('#consentGemini').hidden = !google;
  $('#consentCustom').hidden = google;
}

async function complete() {
  clearErrors();
  const targets = remote();
  if (targets.length && !$('#agree').checked) return showFields({ consent: '需要先同意，才能把聊天内容发出去' });
  const token = $('#accessToken').value;
  const body = { ...servicePart(), persona_name: $('#personaName').value, timezone: $('#timezone').value, diary: $('#diary').checked, neglect: $('#neglect').checked,
    ...(avatar !== undefined ? { avatar } : {}), ...($('#dropToken').checked ? { access_token: null } : token ? { access_token: token } : {}),
    ...(targets.length ? { consent: targets[0] } : {}), ...(skipped || untouched() ? { skip_test: true } : {}) };
  setBusy(true);
  try { await call('/api/setup/complete', body); }
  catch (error) { setBusy(false); return fail(error); }
  await waitForApp(() => {
    if (token && !$('#dropToken').checked) localStorage.setItem(TOKEN, token);
    if ($('#dropToken').checked) localStorage.removeItem(TOKEN);
  });
}

// The setup service closes and the app takes over the same port. Until then there is nobody to answer,
// so failed requests are expected here. When the app could not start, the setup service comes back.
// The two are told apart by the chat page: the setup service sends everybody who wants it here.
async function waitForApp(whenReady) {
  $('#setupForm').hidden = true;
  $('#waiting').hidden = false;
  $('#progress').textContent = '';
  banner('');
  $('#waiting h2').focus();
  const started = Date.now();
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    let response;
    try {
      response = await fetch('/index.html', { cache: 'no-store', redirect: 'manual' });
      if (response.type === 'opaqueredirect') response = await fetch('/api/setup/status', { cache: 'no-store' });
      else if (response.ok) response = null;
      else throw new Error('a proxy in between answers while nobody is there');
    } catch {
      if (Date.now() - started > 60_000) $('#waitingText').textContent = '比平常慢。请看看终端里有没有提示；程序准备好以后，这里仍会自动进入聊天。';
      continue;
    }
    if (response) {
      const answer = await response.json().catch(() => ({}));
      if (answer.state !== 'setup' || answer.failures === failures) continue;
      $('#waiting').hidden = true;
      setBusy(false);
      await load().catch(fail);
      return;
    }
    whenReady();
    sessionStorage.removeItem(CODE);
    location.replace('/');
    return;
  }
}

// --- moving through the steps ---

// The steps this setup goes through, and the one that comes `by` after the current one.
const path = () => person.asks_for_avatar ? STEPS : STEPS.filter(number => number !== AVATAR);
const beside = by => path()[path().indexOf(step) + by];

function show(number) {
  step = number;
  for (const section of document.querySelectorAll('[data-step]')) section.hidden = Number(section.dataset.step) !== step;
  $('#setupForm').hidden = false;
  $('#progress').textContent = `设置 · 第 ${path().indexOf(step) + 1} 步，共 ${path().length} 步`;
  $('#back').hidden = step === 1;
  $('#resume').hidden = step !== 1 || !context.can_resume;
  $('#next').textContent = step === 1 ? '开始设置' : step === STEPS.at(-1) ? '开始聊天' : '下一步';
  if (step === STEPS.at(-1)) paintSummary();
  $('#body').scrollTop = 0;
  $(`[data-step="${step}"] h2`).focus({ preventScroll: true });
}

// What can be seen to be wrong right here; the server checks everything again.
const CHECKS = {
  2() {
    if (!type()) return { service: '请选一个服务' };
    const wrong = {};
    if (type() === 'gemini' && !$('#apiKey').value.trim() && !(context.service?.type === 'gemini' && context.service.has_key)) wrong.api_key = '请填入从 Google 获取的密钥';
    if (type() === 'gemini' && !$('#geminiModel').value.trim()) wrong.model = '请填模型名';
    if (type() === 'custom') {
      if (!$('#baseUrl').value.trim()) wrong.base_url = '请填 API 地址';
      if (!$('#customModel').value.trim()) wrong.model = '请填模型名';
      if (!(Number($('#contextTokens').value) >= context.limits.min_context_tokens)) wrong.context_tokens = `上下文长度至少要 ${context.limits.min_context_tokens}`;
    }
    return wrong;
  },
  5() {
    const token = $('#accessToken').value;
    if (!$('#timezone').value) return { timezone: '请选一个时区' };
    if (token && !/^[\x21-\x7e]+$/.test(token)) return { access_token: '口令只能用英文字母、数字和符号，不能有空格' };
    if (token && token.length < 8) return { access_token: '口令太短，至少 8 位' };
    if (!token && context.password === 'lost' && !$('#dropToken').checked) return { access_token: '请重新设一个口令，或者勾选“不再使用访问口令”' };
    return {};
  }
};

async function next() {
  if (busy) return;
  banner('');
  const wrong = CHECKS[step]?.() ?? {};
  if (Object.keys(wrong).length) return showFields(wrong);
  clearErrors();
  if (step === 2 && !skipped && !untouched() && tested !== JSON.stringify(servicePart()) && !await runTest()) return;
  if (step === 3 && !await checkName()) return;
  if (step === STEPS.at(-1)) return complete();
  show(beside(1));
}

// --- start ---

function askCode(message = '') {
  $('#setupForm').hidden = true;
  $('#waiting').hidden = true;
  $('#codeForm').hidden = false;
  $('#progress').textContent = '设置';
  $('#codeError').textContent = message;
  $('#code').focus();
}

// Fill the form from what is set now; what has been typed in since stays.
function fill() {
  const { service: current, gemini, limits } = context;
  $('#keyLink').href = gemini.key_url;
  $('#termsLink').href = gemini.terms_url;
  $('#defaultModel').textContent = gemini.model;
  $('#contextHint').textContent = `模型一次能看多少内容，在模型的介绍里能查到。越大记得的聊天越多；低于 ${limits.default_context_tokens} 时，稍早的对话很快就看不到了。最少 ${limits.min_context_tokens}。`;
  $('#geminiModel').value = current?.type === 'gemini' ? current.model : gemini.model;
  $('#contextTokens').value = String(current?.type === 'custom' ? current.context_tokens : limits.default_context_tokens);
  if (current?.type === 'custom') {
    $('#baseUrl').value = current.base_url;
    $('#customModel').value = current.model;
    $('#lan').checked = current.lan;
  }
  $('#keptChoice').hidden = !current;
  $('#serviceProblem').hidden = !context.service_problem;
  $('#serviceProblem').textContent = context.service_problem ? `原来的配置有问题：${context.service_problem}` : '';
  if (current) $('#keptText').textContent = [current.model, ...current.addresses].filter(Boolean).join(' · ');
  $(`input[name="service"][value="${current ? 'kept' : 'gemini'}"]`).checked = true;
  $('#webSearch').checked = Boolean(current?.web_search);
  $('#personaName').value = context.persona_name;
  person = context;
  paintPreview();
  fillTimezones(context.timezone);
  $('#diary').checked = context.diary;
  $('#tokenHint').textContent = { on: '已经设过口令，留空表示不改。', lost: '原来的口令读不出来了。请重新设一个，或者勾选下面的“不再使用访问口令”。', off: '' }[context.password]
    + '设了以后，打开聊天页面时要输入它，请记下来。至少 8 位。';
  $('#dropTokenRow').hidden = context.password === 'off';
  $('#agree').checked = false;
}

// Chosen once. Also after a start that failed: by then the choice may have been recorded.
function paintNeglect(first) {
  if (first || context.neglect_locked) $('#neglect').checked = context.neglect;
  $('#neglect').disabled = context.neglect_locked;
  $('#neglectHint b').hidden = context.neglect_locked;
  $('#neglectLocked').hidden = !context.neglect_locked;
}

async function load() {
  const first = !context;
  context = await call('/api/setup/context');
  sessionStorage.setItem(CODE, code);
  $('#codeForm').hidden = true;
  if (first) fill();
  paintService();
  paintPassword();
  paintNeglect(first);
  show(first ? 1 : step);
  // Still agreed when the address has not changed.
  if (first && remote().length && remote().every(address => context.agreed.includes(address))) $('#agree').checked = true;
  if (context.last_error) banner(`上次没有启动成功：${context.last_error}`);
  else if (first && context.settings_problem) banner(`原来的设置有问题：${context.settings_problem}`);
  const status = await (await fetch('/api/setup/status', { cache: 'no-store' })).json().catch(() => ({}));
  failures = status.failures ?? failures;
}

$('#codeForm').addEventListener('submit', event => {
  event.preventDefault();
  code = $('#code').value.trim();
  load().catch(fail);
});
$('#setupForm').addEventListener('submit', event => { event.preventDefault(); void next(); });
$('#back').addEventListener('click', () => { banner(''); show(beside(-1)); });
$('#testButton').addEventListener('click', () => {
  const wrong = CHECKS[2]();
  if (Object.keys(wrong).length) showFields(wrong); else void runTest();
});
$('#skipTest').addEventListener('click', () => { skipped = true; show(3); });
$('#resume').addEventListener('click', async () => {
  setBusy(true);
  try { await call('/api/setup/resume', {}); } catch (error) { setBusy(false); return fail(error); }
  await waitForApp(() => {});
});
for (const radio of document.querySelectorAll('input[name="service"]')) radio.addEventListener('change', () => { clearErrors(); $('#agree').checked = false; changedService(); });
for (const id of ['#apiKey', '#baseUrl', '#customModel', '#geminiModel', '#contextTokens', '#lan', '#webSearch']) $(id).addEventListener('input', changedService);
$('#baseUrl').addEventListener('input', () => { $('#agree').checked = false; });
$('#pickAvatar').addEventListener('click', () => $('#avatarFile').click());
$('#avatarFile').addEventListener('change', event => { const [file] = event.target.files; event.target.value = ''; if (file) void pickAvatar(file); });
$('#clearAvatar').addEventListener('click', () => { avatar = null; paintPreview(); $('#pickAvatar').focus(); });
$('#timezone').addEventListener('change', paintTime);
$('#showToken').addEventListener('click', () => showToken($('#accessToken').type === 'password'));
$('#makeToken').addEventListener('click', () => { $('#accessToken').value = randomToken(); showToken(true); $('#dropToken').checked = false; paintPassword(); });
$('#accessToken').addEventListener('input', () => { if ($('#accessToken').value) $('#dropToken').checked = false; paintPassword(); });
$('#dropToken').addEventListener('change', () => { if ($('#dropToken').checked) $('#accessToken').value = ''; paintPassword(); });

// The code arrives in the part of the address that is never sent to a server; take it out of sight.
function begin() {
  code = new URLSearchParams(location.hash.slice(1)).get('code') || sessionStorage.getItem(CODE) || '';
  if (location.hash) history.replaceState(null, '', location.pathname);
  if (code) load().catch(fail); else askCode();
}
// The link opened in a tab that already shows this page does not load it again.
addEventListener('hashchange', begin);
begin();
