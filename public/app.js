const $ = selector => document.querySelector(selector);
const messagesEl = $('#messages');
const input = $('#input');
const composer = $('#composer');
const send = $('#send');
const jump = $('#jump');
const menu = $('#menu');
const menuButton = $('#menuButton');
const page = globalThis.OpenIcePage;
let serverMessages = [];
let serverQueued = [];
let hiddenThroughId = 0;
let pending = loadPending();
const sendingIds = new Set();
let refreshPromise;
const retryTimers = new Map();
// Rendered rows stay in the page across refreshes (key -> { el, sig }); only what changed is touched.
const rows = new Map();
let loaded = false;
let settled = false;
let pinned = true;
let lastScrollTop = 0;
let closed = false;
let greeting = [];                 // two lines for an empty chat; they come with the state
let link = { text: '连接中', ok: false };
// A new time marker after this much silence, or this long since the last one.
const QUIET_GAP = 5 * 60_000;
const MARKER_EVERY = 20 * 60_000;
// Replies that have just arrived come out one at a time, each after a short "typing" pause, instead
// of all at once. `held` lists the ones not on the page yet ({ id, pause }), in order.
const held = [];
let revealTimer = null;
let seenIds = null;
let lastRefreshAt = 0;
const FRESH_WINDOW = 15_000;
const MAX_STAGED = 6;
let title = document.title;
// Attachments. Everything below stays inert unless /api/state says the backend takes them and
// attachments.js has loaded: then a "+" appears next to the send button.
const kit = globalThis.OpenIceAttachments;
const media = kit?.createStore(id => api(`/api/attachments/${encodeURIComponent(id)}`).then(response => response.blob()));
const attach = $('#attach');
const plus = $('#plus');
const attachMenu = $('#attachMenu');
// Only fallbacks for fields the state leaves out; the numbers that count are the ones in /api/state.
// They match the backend's ATTACHMENT_LIMITS.
const LIMITS = { maxImages: 4, imageMaxBytes: 3_145_728, audioMaxBytes: 10_485_760, audioMaxSeconds: 300, messageMaxBytes: 8_388_608 };
const TOO_LARGE = '这条消息的附件太大了：放弃它，去掉一些再发';
let attachCaps = null;
const draft = [];          // chosen, prepared, not sent yet: { kind, mime, blob, bytes, seconds?, name, preview, state, problem, uploaded? }
let preparing = false;
let uploading = false;
let openViewer = null;

function loadPending() {
  try {
    const saved = JSON.parse(localStorage.getItem('openice-pending-turns') || 'null');
    return Array.isArray(saved) ? saved.filter(item => typeof item?.id === 'string' && typeof item.content === 'string') : [];
  } catch { return []; }
}

function savePending(items) {
  pending = items;
  localStorage.setItem('openice-pending-turns', JSON.stringify(items));
  send.disabled = input.disabled;
}

function updatePending(id, changes) {
  savePending(pending.map(item => item.id === id ? { ...item, ...changes } : item));
}

const askToken = () => { if (!$('#tokenDialog').open) $('#tokenDialog').showModal(); };
const api = (path, options = {}) => page.request(path, { ...options,
  headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) } }, askToken);

async function boot() {
  try {
    await refreshState();
    renderCurrent();
    if (!input.disabled) await health();
  } catch (error) {
    if (!error.message.includes('口令')) setStatus('连接失败', false);
  }
  if (!input.disabled) for (const item of pending) {
    if (item.status === 'sending' || item.status === 'uncertain') void sendPending(item.id);
  }
}

// The name and the timezone come with the state; until then the page keeps its neutral wording.
function introduce(state) {
  page.adopt(state);
  greeting = state.greeting;
  if (!page.name() || title === page.name()) return;
  if (document.title === title) document.title = page.name();
  title = page.name();
  messagesEl.setAttribute('aria-label', page.withName('和{name}的对话'));
  if (!closed) input.placeholder = page.withName('跟{name}说点什么…');
}

function refreshState() {
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    const ids = pending.slice(0, 100).map(item => item.id).join(',');
    const state = await (await api(`/api/state${ids ? `?request_ids=${encodeURIComponent(ids)}` : ''}`)).json();
    $('#model').textContent = `模型 · ${state.model}`;
    introduce(state);
    attachCaps = kit && state.attachments && typeof state.attachments === 'object' ? { ...LIMITS, ...state.attachments } : null;
    paintAttach();
    const newQueued = state.pendingMessages || [];
    const changed = state.messages.length !== serverMessages.length ||
      state.messages.some((item, index) => item.id !== serverMessages[index]?.id) ||
      newQueued.length !== serverQueued.length ||
      newQueued.some((item, index) => item.request_id !== serverQueued[index]?.request_id);
    stage(state.messages);
    serverMessages = state.messages;
    serverQueued = newQueued;
    loaded = true;
    const known = new Set([...serverMessages.map(item => item.request_id), ...serverQueued.map(item => item.request_id),
      ...Object.entries(state.requestStatuses || {}).filter(([, status]) => status !== 'unknown').map(([id]) => id)]);
    const outstanding = pending.filter(item => !known.has(item.id));
    const reconciled = outstanding.length !== pending.length;
    if (reconciled) {
      for (const item of pending) if (known.has(item.id) && retryTimers.has(item.id)) {
        clearTimeout(retryTimers.get(item.id));
        retryTimers.delete(item.id);
      }
      savePending(outstanding);
    }
    if (changed || reconciled) renderCurrent();
    if (state.closed) enterClosed();
    else {
      if (closed) leaveClosed();
      setStatus('在呢', true);
    }
    return state;
  })().finally(() => { refreshPromise = null; });
  return refreshPromise;
}

// Decide which of the messages in a fresh state are replies that arrived just now. Only those are
// held back: not the first load, not what turns up after the page has been away or in the background
// (nobody watched it arrive), and not a pile of them.
function stage(messages) {
  const now = performance.now();
  const watching = seenIds && !document.hidden && now - lastRefreshAt < FRESH_WINDOW;
  const arrived = watching ? messages.filter(item => item.role === 'assistant' && !seenIds.has(item.id)) : [];
  seenIds ||= new Set();
  for (const item of messages) seenIds.add(item.id);
  lastRefreshAt = now;
  if (!arrived.length || arrived.length > MAX_STAGED) return;
  held.push(...arrived.map(item => ({ id: item.id, pause: Math.min(2200, 600 + 50 * [...item.content].length) })));
  if (!revealTimer) revealNext();
}

function revealNext() {
  if (!held.length) return;
  revealTimer = setTimeout(() => {
    revealTimer = null;
    held.shift();
    renderCurrent();
    revealNext();
  }, held[0].pause);
}

function renderCurrent() {
  const unrevealed = new Set(held.map(item => item.id));
  // A message the server has stored was committed together with its reply, so a delivery line is
  // only shown for what is still waiting: queued on the server, or pending here.
  const items = serverMessages.filter(item => item.id > hiddenThroughId && !unrevealed.has(item.id))
    .map(item => ({ ...item, deliveryStatus: '' }));
  // Her reply is in but not on the page yet: what it answers still reads as delivered.
  if (held.length) {
    for (let index = items.length - 1; index >= 0 && items[index].role === 'user'; index--) {
      if (items[index].request_id) items[index].deliveryStatus = 'delivered';
    }
  }
  items.push(...serverQueued.map(item => ({ role: 'user', content: item.content,
    created_at: item.created_at, request_id: item.request_id, deliveryStatus: 'delivered', attachments: item.attachments })));
  const known = new Set(items.map(item => item.request_id));
  items.push(...pending.filter(item => !known.has(item.id)).map(item => ({ role: 'user', content: item.content,
    created_at: item.created_at, deliveryStatus: item.status, request_id: item.id, attachments: item.attachments, problem: item.problem })));
  items.sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')) || (a.id || 0) - (b.id || 0));
  renderMessages(items);
  paintStatus();
}

async function health() {
  try {
    const result = await (await api('/api/health')).json();
    setStatus(result.ok ? '在呢' : '模型没睡醒', result.ok);
  } catch { setStatus('模型没睡醒', false); }
}

function setStatus(text, ok) {
  link = { text, ok };
  paintStatus();
}

// Delivered and not answered yet: on the server's queue, or acknowledged on this page.
function awaitingReply() {
  return serverQueued.length > 0 || pending.some(item => item.status === 'delivered');
}

function paintStatus() {
  const typing = !closed && link.ok && held.length > 0;
  const waiting = !closed && link.ok && awaitingReply();
  const status = $('#status');
  status.textContent = closed ? '关系已结束' : typing ? '正在输入…' : waiting ? '已送达，等她回话' : link.text;
  status.classList.toggle('online', link.ok && !closed);
  $('#progress').classList.toggle('on', typing || waiting);
}

function enterClosed() {
  closed = true;
  input.disabled = true;
  send.disabled = true;
  input.placeholder = '关系已结束';
  $('#restartBar').hidden = false;
  clearDraft();
  paintAttach();
  renderCurrent();
}

function leaveClosed() {
  closed = false;
  input.disabled = false;
  send.disabled = false;
  input.placeholder = page.name() ? page.withName('跟{name}说点什么…') : '说点什么…';
  $('#restartBar').hidden = true;
  if (!restarting && $('#restartDialog').open) $('#restartDialog').close();
  paintAttach();
  renderCurrent();
}

// --- starting over after the relationship has ended: asked twice, because it deletes all she remembers ---

let restartStep = 0;
let restarting = false;
// The last message from before, so that a line can be drawn after it. Only this browser knows it; it is not a message.
const RESTARTED = 'openice-restarted-after';
const markOf = item => `${item.id}|${item.created_at}`;

function askRestart(step) {
  restartStep = step;
  $('#restartTitle').textContent = step === 1 ? '第一次确认' : '第二次确认';
  $('#restartText').textContent = step === 1
    ? '重新开始会永久删除她的全部记忆、日记、心情和你们的关系，以及现在这段对话的上下文，不能恢复。聊天记录和图片还能看到，但她不会再记得。'
    : '再次确认：真的要永久删除她的全部记忆、日记、心情、你们的关系和这段对话的上下文吗？删除以后不能恢复。';
  $('#confirmRestart').textContent = step === 1 ? '继续' : '删除并重新开始';
  $('#restartError').textContent = '';
  $('#restartDialog').showModal();
}

$('#restart').addEventListener('click', () => askRestart(1));
$('#cancelRestart').addEventListener('click', () => $('#restartDialog').close());
$('#restartDialog').addEventListener('cancel', event => { if (restarting) event.preventDefault(); });
$('#confirmRestart').addEventListener('click', () => {
  if (restarting) return;
  if (restartStep === 2) return void restart();
  $('#restartDialog').close();
  setTimeout(() => { if (closed) askRestart(2); }, 120);
});

async function restart() {
  const buttons = [$('#confirmRestart'), $('#cancelRestart')];
  restarting = true;
  for (const button of buttons) button.disabled = true;
  $('#restartError').textContent = '';
  let problem;
  try {
    await api('/api/relationship/restart', { method: 'POST', body: JSON.stringify({ confirm: 'delete-memories' }) });
    await refreshPromise?.catch(() => {});     // asked before the restart: its answer may still say "ended"
    leaveClosed();
    await refreshState().catch(() => {});      // what was still waiting has been answered with the end
  } catch (error) {
    problem = error;
    // The answer may have been lost on the way, or another page was faster: what counts is the state.
    if (!error.message.includes('口令')) {
      await refreshPromise?.catch(() => {});
      await refreshState().catch(() => {});
    }
  }
  restarting = false;
  for (const button of buttons) button.disabled = false;
  if (closed) {
    $('#restartError').textContent = problem.httpStatus || problem.message.includes('口令') ? problem.message : '没有成功：连不上程序，请稍后再试';
    return;
  }
  const last = serverMessages.at(-1);
  if (last) localStorage.setItem(RESTARTED, markOf(last));
  $('#restartDialog').close();
  pinned = true;
  renderCurrent();
  input.focus();
}

// Reconcile the list instead of rebuilding it: emptying the container collapses its height, which
// throws the viewport to the top and makes every refresh replay the whole scroll from there.
function renderMessages(items) {
  const wanted = layout(items);
  const keys = new Set(wanted.map(row => row.key));
  const anchor = pinned ? null : firstVisibleRow(keys);
  let touched = false;
  let added = false;
  let incoming = false;
  for (const [key, row] of rows) {
    if (keys.has(key)) continue;
    row.el.remove();
    for (const id of row.media || []) media.release(id);
    rows.delete(key);
    touched = true;
  }
  wanted.forEach((want, index) => {
    let row = rows.get(want.key);
    if (!row) {
      // Rows that appear after the first draw slide in once; the class must outlive repaints of the
      // row (a sent message is repainted within milliseconds, when its delivery line changes).
      row = { el: document.createElement('div'), sig: null, fresh: settled };
      if (row.fresh) row.el.addEventListener('animationend', () => { row.fresh = false; row.el.classList.remove('arrive'); });
      rows.set(want.key, row);
      added = true;
      incoming ||= want.item?.role === 'assistant';
    }
    if (row.sig !== want.sig) {
      paintRow(row.el, want, row.fresh, row);
      row.sig = want.sig;
      touched = true;
    }
    if (messagesEl.children[index] !== row.el) {
      messagesEl.insertBefore(row.el, messagesEl.children[index] || null);
      touched = true;
    }
  });
  // Until the server state has been drawn once there is nothing to animate towards: jump to the end.
  if (!settled) scrollDown(false);
  else if (pinned && touched) scrollDown(added);
  else if (!pinned) {
    // The server only returns the latest messages, so old rows drop off the top while someone reads.
    if (anchor?.el.parentNode === messagesEl) {
      const drift = anchor.el.getBoundingClientRect().top - messagesEl.getBoundingClientRect().top - anchor.offset;
      if (Math.abs(drift) >= 1) messagesEl.scrollTop += drift;
    }
    if (incoming) jump.hidden = false;
  }
  if (incoming && settled && document.hidden) document.title = `${title} · 有新消息`;
  if (loaded) settled = true;
}

// Turn the messages into the rows of the list: time markers between groups, the messages (each knowing
// whether it opens or closes a run from the same side), and the two standalone rows.
function layout(items) {
  const out = [];
  const keys = new Set();
  const restartedAfter = localStorage.getItem(RESTARTED);
  let previousAt = NaN;
  let markedAt = NaN;
  for (const item of items) {
    const key = item.request_id ? `r:${item.request_id}` : `m:${item.id}`;
    if (keys.has(key)) continue;
    keys.add(key);
    const at = Date.parse(item.created_at);
    if (Number.isFinite(at)) {
      if (!(at - previousAt < QUIET_GAP) || !(at - markedAt < MARKER_EVERY) || !sameDay(at, previousAt)) {
        const text = timeLabel(at);
        out.push({ key: `t:${key}`, kind: 'time', text, sig: text });
        markedAt = at;
      }
      previousAt = at;
    }
    out.push({ key, kind: 'message', item });
    if (restartedAfter && markOf(item) === restartedAfter) {
      out.push({ key: 'restarted', kind: 'notice', text: '重新开始。她不记得之前的事了。', sig: 'restarted' });
    }
  }
  out.forEach((row, index) => {
    if (row.kind !== 'message') return;
    row.head = out[index - 1]?.item?.role !== row.item.role;
    row.tail = out[index + 1]?.item?.role !== row.item.role;
    row.sig = JSON.stringify([row.item.role, row.item.content, row.item.created_at, row.item.deliveryStatus, row.head, row.tail,
      kit ? kit.ids(row.item.attachments) : []]);
  });
  if (closed && !held.length && !items.at(-1)?.content.includes('关系已结束')) {
    out.push({ key: 'closed', kind: 'notice', text: '关系已结束', sig: 'closed' });
  }
  if (!out.length && loaded) out.push({ key: 'welcome', kind: 'welcome', greeting, sig: greeting.join('\n') });
  return out;
}

function sameDay(a, b) {
  return Number.isFinite(b) && page.parts(a).number === page.parts(b).number;
}

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

function timeLabel(at) {
  const date = page.parts(at);
  const now = page.parts(Date.now());
  const days = now.number - date.number;
  if (days === 0) return date.clock;
  if (days === 1) return `昨天 ${date.clock}`;
  if (days > 1 && days < 7) return `${WEEKDAYS[(date.number + 4) % 7]} ${date.clock}`;   // 1970-01-01 was a Thursday
  return `${date.year === now.year ? '' : `${date.year}年`}${date.month}月${date.day}日 ${date.clock}`;
}

function paintRow(el, row, fresh, state) {
  if (row.kind === 'message') return paintMessage(el, row, fresh, state);
  el.className = row.kind;
  if (row.kind !== 'welcome') {
    el.textContent = row.text;
    return;
  }
  const title = document.createElement('h2');
  title.textContent = row.greeting[0];
  const line = document.createElement('p');
  line.textContent = row.greeting[1];
  el.replaceChildren(title, line);
}

// A repaint keeps the bubble and swaps only the delivery line, so a screen reader following the log
// is not read the same message again each time its status changes.
function paintMessage(wrap, { item, head, tail }, fresh, row) {
  const { role, content = '', created_at: date, deliveryStatus = '', request_id: requestId = '', problem } = item;
  wrap.className = ['message', role, head && 'head', tail && 'tail', fresh && 'arrive'].filter(Boolean).join(' ');
  let bubble = wrap.children[0];
  if (!bubble) {
    bubble = document.createElement('div');
    bubble.className = 'bubble';
    wrap.append(bubble);
  }
  const attached = kit ? kit.ids(item.attachments) : [];
  if (attached.length || row.media?.length) paintMedia(bubble, item, attached, row, content);
  else if (bubble.textContent !== content) bubble.textContent = content;
  if (Number.isFinite(Date.parse(date))) bubble.title = page.dateTime(date);
  wrap.children[1]?.remove();
  if (deliveryStatus) {
    const notice = document.createElement('div');
    notice.className = `delivery ${deliveryStatus}`;
    // Refused because its attachments together are too large: sending it again can never work.
    const hopeless = deliveryStatus === 'failed' && problem === 'too-large';
    notice.textContent = hopeless ? TOO_LARGE : deliveryStatus === 'failed' ? '发送失败' :
      deliveryStatus === 'uncertain' ? '连接中断，正在确认是否送达' :
      deliveryStatus === 'delivered' || deliveryStatus === 'confirmed' ? '已送达' : '发送中';
    if (!hopeless && (deliveryStatus === 'uncertain' || deliveryStatus === 'failed')) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = '重试';
      retry.addEventListener('click', () => { void sendPending(requestId); });
      notice.append(retry);
    }
    if (deliveryStatus === 'failed') {
      const abandon = document.createElement('button');
      abandon.type = 'button';
      abandon.textContent = '放弃';
      abandon.addEventListener('click', () => {
        const item = pending.find(turn => turn.id === requestId);
        if (item?.status === 'failed' && !sendingIds.has(item.id)) {
          savePending(pending.filter(turn => turn.id !== item.id));
          renderCurrent();
        }
      });
      notice.append(abandon);
    }
    wrap.append(notice);
  }
}

// A bubble with attachments holds the pictures or the player first and the text (if any) after them.
// The media part is rebuilt only when the attachments themselves change, so a repaint for a delivery
// line does not interrupt a recording that is playing.
function paintMedia(bubble, item, attached, row, content) {
  const key = attached.join(',');
  if (row.mediaKey !== key) {
    for (const id of row.media || []) media.release(id);
    row.mediaKey = key;
    row.media = [];
    bubble.replaceChildren();
    if (attached.length) {
      const holder = document.createElement('div');
      holder.className = 'media';
      row.media = kit.render(holder, item.attachments, media, url => (openViewer ||= kit.viewer($('#viewer')))(url));
      bubble.append(holder);
    }
  }
  if (!attached.length) {
    bubble.className = 'bubble';
    if (bubble.textContent !== content) bubble.textContent = content;
    return;
  }
  bubble.className = content ? 'bubble' : 'bubble media-only';
  let text = bubble.children[1];
  if (!content) return void text?.remove();
  if (!text) {
    text = document.createElement('span');
    text.className = 'text';
    bubble.append(text);
  }
  if (text.textContent !== content) text.textContent = content;
}

// The topmost row in view that is still wanted after this refresh, and where it sits.
function firstVisibleRow(keys) {
  const staying = new Set();
  for (const [key, row] of rows) if (keys.has(key)) staying.add(row.el);
  const top = messagesEl.getBoundingClientRect().top;
  for (const el of messagesEl.children) {
    if (!staying.has(el)) continue;
    const box = el.getBoundingClientRect();
    if (box.bottom > top) return { el, offset: box.top - top };
  }
  return null;
}

composer.addEventListener('submit', event => {
  event.preventDefault();
  const message = input.value.trim();
  if ((!message && !draft.length) || input.disabled || uploading || preparing) return;
  if (draft.length) return void sendAttached(message);
  queueTurn(message);
});

// From here on a message with attachments is an ordinary pending turn: same id rules, same resend.
function queueTurn(message, attachments = []) {
  const turn = { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`,
    content: message, created_at: new Date().toISOString(), status: 'sending', ...(attachments.length ? { attachments } : {}) };
  savePending([...pending, turn]);
  input.value = '';
  resizeInput();
  pinned = true;
  renderCurrent();
  input.focus();
  void sendPending(turn.id);
}

async function sendPending(id) {
  const turn = pending.find(item => item.id === id);
  if (!turn || sendingIds.has(id) || input.disabled) return;
  if (retryTimers.has(id)) { clearTimeout(retryTimers.get(id)); retryTimers.delete(id); }
  sendingIds.add(id);
  if (turn.status !== 'sending') {
    updatePending(id, { status: 'sending' });
    renderCurrent();
  }

  let accepted = false;
  try {
    const body = { message: turn.content, request_id: turn.id };
    if (turn.attachments?.length) body.attachments = turn.attachments.map(item => typeof item === 'string' ? item : item.id);
    const response = await api('/api/chat', { method: 'POST', body: JSON.stringify(body) });
    if (response.headers.get('Content-Type')?.includes('application/json')) {
      const ack = await response.json();
      if (ack.type !== 'ack' || ack.request_id !== id) throw new Error('排队确认格式不正确');
      accepted = true;
      updatePending(id, { status: 'delivered' });
      renderCurrent();
      await refreshState().catch(() => {});
      return;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let reply;
    try {
      while (true) {
        const { value, done } = await reader.read();
        buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        if (done && buffer.trim()) lines.push(buffer);
        for (const line of lines) {
          if (!line.trim()) continue;
          const event = JSON.parse(line);
          // Consume the stream silently; only the completed reply becomes a message.
          if (event.type === 'ack' && event.request_id === id) {
            accepted = true;
            if (pending.some(item => item.id === id)) {
              updatePending(id, { status: 'delivered' });
              renderCurrent();
            }
          } else if (event.type === 'done') {
            reply = event;
          } else if (event.type === 'error') {
            const failure = new Error(event.error);
            failure.serverFailure = true;
            throw failure;
          }
        }
        if (done) break;
      }
    } finally {
      reader.releaseLock();
    }
    if (typeof reply?.content !== 'string' || !reply.content.trim()) {
      throw new Error('回复未完整接收，请稍后查看聊天记录。');
    }
    if (pending.some(item => item.id === id)) {
      updatePending(id, { status: 'delivered' });
      renderCurrent();
    }
    await refreshState();
    if (reply.closed) enterClosed();
  } catch (error) {
    if (!pending.some(item => item.id === id)) return;
    if (accepted) {
      updatePending(id, { status: 'delivered' });
      renderCurrent();
      void refreshState().catch(() => {});
      setStatus('已送达，等她回话', true);
      return;
    }
    if (error.message.includes('口令')) {
      updatePending(id, { status: 'uncertain' });
      renderCurrent();
      return;
    }
    if (error.httpStatus === 413 && turn.attachments?.length) {
      updatePending(id, { status: 'failed', problem: 'too-large' });
      renderCurrent();
      setStatus('这条消息的附件太大了', false);
    } else if (error.serverFailure || error.httpStatus) {
      updatePending(id, { status: 'failed' });
      renderCurrent();
      setStatus(error.message || '发送失败', false);
    } else {
      updatePending(id, { status: 'uncertain' });
      renderCurrent();
      setStatus('连接中断，正在重连', false);
      retryTimers.set(id, setTimeout(() => {
        retryTimers.delete(id);
        void refreshState().catch(() => {});
        void sendPending(id);
      }, 5000));
    }
  } finally {
    sendingIds.delete(id);
    send.disabled = input.disabled;
  }
}

input.addEventListener('input', resizeInput);
input.addEventListener('keydown', event => {
  // Enter that confirms an input-method candidate is not a send.
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    composer.requestSubmit();
  }
});

function resizeInput() {
  input.style.height = 'auto';
  const border = input.offsetHeight - input.clientHeight || 0;
  input.style.height = `${Math.min(input.scrollHeight + border, 150)}px`;
}

$('#clearChat').addEventListener('click', () => {
  setMenu(false);
  if (pending.length || serverQueued.length) return alert('等消息确认后再清空吧。');
  hiddenThroughId = serverMessages.at(-1)?.id || hiddenThroughId;
  renderCurrent();
});

function setMenu(open) {
  menu.hidden = !open;
  menuButton.setAttribute('aria-expanded', String(open));
}

menuButton.addEventListener('click', () => setMenu(menu.hidden));
document.addEventListener('click', event => {
  if (!menu.hidden && !menu.contains(event.target) && !menuButton.contains(event.target)) setMenu(false);
  if (!attachMenu.hidden && !attachMenu.contains(event.target) && !plus.contains(event.target)) setAttachMenu(false);
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || menu.hidden) return;
  setMenu(false);
  menuButton.focus();
});
jump.addEventListener('click', () => scrollDown(true));

// --- attachments: the "+" menu, preparing what was picked, the cards above the input, uploading ---

function paintAttach() {
  const usable = Boolean(attachCaps && (attachCaps.image || attachCaps.audio)) && !closed;
  attach.hidden = !usable;
  $('#pickImageItem').hidden = !attachCaps?.image;
  $('#pickAudioItem').hidden = !attachCaps?.audio;
  plus.disabled = uploading || preparing;
  if (!usable) setAttachMenu(false);
}

function setAttachMenu(open) {
  attachMenu.hidden = !open;
  plus.setAttribute('aria-expanded', String(open));
  if (open) menuItems()[0]?.focus();
}

const menuItems = () => [$('#pickImageItem'), $('#pickAudioItem')].filter(item => !item.hidden);

plus.addEventListener('click', () => setAttachMenu(attachMenu.hidden));
attachMenu.addEventListener('keydown', event => {
  const items = menuItems();
  const at = items.indexOf(document.activeElement);
  if (event.key === 'Escape') {
    event.preventDefault();
    setAttachMenu(false);
    plus.focus();
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    items[(at + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
  } else if (event.key === 'Tab') setAttachMenu(false);
});

function note(text, problem = false) {
  const line = $('#trayNote');
  line.textContent = text;
  line.classList.toggle('problem', problem);
  $('#tray').hidden = !draft.length && !text;
}

function paintTray() {
  $('#cards').replaceChildren(...draft.map(card));
  $('#tray').hidden = !draft.length && !$('#trayNote').textContent;
  send.disabled = input.disabled || uploading || preparing;
  input.readOnly = uploading;
  paintAttach();
}

function card(item) {
  const box = document.createElement('div');
  box.className = `card ${item.kind}${item.state === 'failed' ? ' failed' : ''}`;
  if (item.kind === 'image') {
    const image = document.createElement('img');
    image.src = item.preview;
    image.alt = item.name;
    box.append(image);
  } else {
    const label = document.createElement('span');
    label.textContent = `${item.name} · ${kit.formatSeconds(item.seconds)}`;
    box.append(label);
  }
  const state = item.state === 'uploading' ? '上传中…' : item.state === 'done' ? '已上传' : item.state === 'failed' ? item.problem : '';
  if (state) {
    const line = document.createElement('span');
    line.className = 'state';
    line.textContent = state;
    box.append(line);
  }
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'remove';
  remove.textContent = '×';
  remove.setAttribute('aria-label', item.kind === 'image' ? `去掉图片 ${item.name}` : `去掉音频 ${item.name}`);
  remove.disabled = uploading;
  remove.addEventListener('click', () => {
    if (uploading) return;
    draft.splice(draft.indexOf(item), 1);
    if (item.preview) URL.revokeObjectURL(item.preview);
    note('');
    paintTray();
  });
  box.append(remove);
  return box;
}

function clearDraft() {
  for (const item of draft.splice(0)) if (item.preview) URL.revokeObjectURL(item.preview);
  paintTray();
}

$('#pickImageItem').addEventListener('click', () => {
  setAttachMenu(false);
  if (draft.some(item => item.kind === 'audio')) return note('已经选了一段音频：先发掉它或去掉它，再选图片', true);
  if (draft.length >= attachCaps.maxImages) return note(`一次最多 ${attachCaps.maxImages} 张图`, true);
  $('#pickImage').click();
});

$('#pickAudioItem').addEventListener('click', () => {
  setAttachMenu(false);
  if (draft.some(item => item.kind === 'image')) return note('已经选了图片：先发掉它们或去掉它们，再选音频', true);
  if (draft.length) return note('一次只发一段音频：先去掉这一段', true);
  $('#pickAudio').click();
});

$('#pickImage').addEventListener('change', event => {
  const files = [...event.target.files];
  event.target.value = '';
  void addPicked(files, 'image');
});

$('#pickAudio').addEventListener('change', event => {
  const files = [...event.target.files].slice(0, 1);
  event.target.value = '';
  void addPicked(files, 'audio');
});

const megabytes = bytes => bytes >= 1_048_576 ? `${(bytes / 1_048_576).toFixed(1).replace(/\.0$/, '')} MB` : `${Math.round(bytes / 1024)} KB`;

async function addPicked(files, kind) {
  if (!files.length || !attachCaps) return;
  const room = kind === 'image' ? attachCaps.maxImages : 1;
  const problems = [];
  let left = 0;
  preparing = true;
  note('正在处理…');
  paintTray();
  try {
    // Files that cannot be used do not take a place; whatever does not fit is counted and reported.
    for (const file of files) {
      if (draft.length >= room) { left++; continue; }
      try {
        const prepared = kind === 'image'
          ? await kit.prepareImage(file, { maxBytes: attachCaps.imageMaxBytes })
          : await kit.prepareAudio(file, { maxSeconds: attachCaps.audioMaxSeconds, maxBytes: attachCaps.audioMaxBytes });
        // The attachments of one message together may not exceed messageMaxBytes.
        const used = draft.reduce((sum, item) => sum + item.bytes, 0);
        if (used + prepared.bytes > attachCaps.messageMaxBytes) {
          problems.push(`${file.name}：加上它，这条消息的附件就超过 ${megabytes(attachCaps.messageMaxBytes)} 了`
            + `（还剩 ${megabytes(Math.max(0, attachCaps.messageMaxBytes - used))}，这个有 ${megabytes(prepared.bytes)}）`);
          continue;
        }
        draft.push({ ...prepared, preview: kind === 'image' ? URL.createObjectURL(prepared.blob) : '', state: '', problem: '' });
      } catch (error) { problems.push(`${file.name}：${error.message}`); }
    }
  } finally {
    if (left) problems.unshift(`一次最多 ${attachCaps.maxImages} 张图，多出来的 ${left} 张没有加上`);
    preparing = false;
    note(problems.join('；'), problems.length > 0);
    paintTray();
  }
}

// Uploads happen only now, when the message is really being sent. If one fails nothing is sent: the
// cards stay and say what went wrong, and sending again retries what has not been uploaded yet.
async function sendAttached(message) {
  uploading = true;
  paintTray();
  try {
    for (const [index, item] of draft.entries()) {
      if (item.uploaded) continue;
      item.state = 'uploading';
      item.problem = '';
      note(`正在上传 ${index + 1}/${draft.length}…`);
      paintTray();
      try {
        item.uploaded = await kit.upload(item, api);
        media.adopt(item.uploaded.id, item.blob);
        item.state = 'done';
      } catch (error) {
        item.state = 'failed';
        item.problem = kit.uploadProblem(error, item);
        note(`${item.problem}。这条消息还没发出，再按一次发送会重试`, true);
        if (error.httpStatus === 409) void refreshState().catch(() => {});
        return;
      }
    }
    const attachments = draft.map(item => item.uploaded);
    clearDraft();
    note('');
    queueTurn(message, attachments);
  } finally {
    uploading = false;
    paintTray();
  }
}

$('#tokenForm').addEventListener('submit', event => {
  event.preventDefault();
  page.setToken($('#tokenInput').value);
  $('#tokenDialog').close();
  boot();
});

// The view follows the newest message only while the reader is at the end of the list. Scrolling up
// releases it; coming back to the end (or sending a message) takes hold of it again.
function scrollDown(smooth = true) {
  pinned = true;
  jump.hidden = true;
  messagesEl.scrollTo({ top: messagesEl.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
}

messagesEl.addEventListener('scroll', () => {
  const top = messagesEl.scrollTop;
  if (messagesEl.scrollHeight - top - messagesEl.clientHeight < 64) {
    pinned = true;
    jump.hidden = true;
  } else if (top < lastScrollTop) pinned = false;
  lastScrollTop = top;
});
// The list changes height when the input grows or the on-screen keyboard opens: stay at the end.
if (typeof ResizeObserver === 'function') {
  new ResizeObserver(() => { if (pinned && settled) scrollDown(false); }).observe(messagesEl);
}

// In the background the page keeps asking only while a reply is awaited, so the tab title can say
// when it has come.
setInterval(() => {
  if (!document.hidden || awaitingReply()) void refreshState().catch(() => setStatus('连接中断，正在重连', false));
}, 5000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  document.title = title;
  void refreshState().catch(() => setStatus('连接中断，正在重连', false));
});

boot();
