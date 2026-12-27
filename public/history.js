const $ = selector => document.querySelector(selector);
const historyEl = $('#history');
const dateSelect = $('#historyDate');
const page = globalThis.OpenIcePage;
// Attachments are fetched with the token and released when another day is shown.
const kit = globalThis.OpenIceAttachments;
const media = kit?.createStore(id => api(`/api/attachments/${encodeURIComponent(id)}`).then(response => response.blob()));
let shown = [];
let openViewer = null;

const askToken = () => { if (!$('#tokenDialog').open) $('#tokenDialog').showModal(); };
const api = (path, options) => page.request(path, options, askToken);

async function boot() {
  try {
    // First of all: the times below are shown in the timezone it names.
    await page.introduce(askToken);
    $('#albumLink').hidden = !kit;
    const { dates } = await (await api('/api/history/dates')).json();
    dateSelect.innerHTML = '';
    if (!dates.length) {
      dateSelect.disabled = true;
      historyEl.innerHTML = '<p class="memory-empty">还没有聊天记录。</p>';
      return;
    }
    for (const item of dates) {
      const option = document.createElement('option');
      option.value = item.date;
      option.textContent = `${page.dayTitle(item.date)} · ${item.count} 条`;
      dateSelect.append(option);
    }
    // ?date=YYYY-MM-DD (the album links here) opens that day when there is one.
    const asked = new URLSearchParams(location.search).get('date');
    dateSelect.value = dates.some(item => item.date === asked) ? asked : dates[0].date;
    await loadDate(dateSelect.value);
  } catch (error) {
    if (!error.message.includes('口令')) showError(error.message);
  }
}

async function loadDate(date) {
  historyEl.innerHTML = '<p class="memory-empty">正在翻聊天记录……</p>';
  try {
    const { messages } = await (await api(`/api/history?date=${encodeURIComponent(date)}`)).json();
    render(messages);
  } catch (error) {
    if (!error.message.includes('口令')) showError(error.message);
  }
}

// Same look as the chat page: a time opens each group (five quiet minutes start a new one), and
// bubbles from the same side sit together.
const QUIET_GAP = 5 * 60_000;

function render(messages) {
  for (const id of shown.splice(0)) media.release(id);
  historyEl.innerHTML = '';
  if (!messages.length) {
    historyEl.innerHTML = '<p class="memory-empty">这一天没有聊天记录。</p>';
    return;
  }
  const rows = [];
  let previousAt = NaN;
  for (const item of messages) {
    const at = Date.parse(item.created_at);
    if (Number.isFinite(at)) {
      if (!(at - previousAt < QUIET_GAP)) rows.push({ at });
      previousAt = at;
    }
    rows.push({ item });
  }
  rows.forEach((row, index) => {
    if (!row.item) {
      const time = document.createElement('time');
      time.className = 'time';
      time.dateTime = new Date(row.at).toISOString();
      time.textContent = page.parts(row.at).clock;
      historyEl.append(time);
      return;
    }
    const { role, content, created_at: date } = row.item;
    const wrap = document.createElement('div');
    wrap.className = ['message', role, rows[index - 1]?.item?.role !== role && 'head',
      rows[index + 1]?.item?.role !== role && 'tail'].filter(Boolean).join(' ');
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    const attached = kit ? kit.ids(row.item.attachments) : [];
    if (attached.length) {
      const holder = document.createElement('div');
      holder.className = 'media';
      shown.push(...kit.render(holder, row.item.attachments, media, url => (openViewer ||= kit.viewer($('#viewer')))(url)));
      bubble.append(holder);
      if (content) {
        const text = document.createElement('span');
        text.className = 'text';
        text.textContent = content;
        bubble.append(text);
      } else bubble.className = 'bubble media-only';
    } else bubble.textContent = content;
    if (Number.isFinite(Date.parse(date))) bubble.title = page.dateTime(date);
    wrap.append(bubble);
    historyEl.append(wrap);
  });
  historyEl.scrollTop = historyEl.scrollHeight;
}

function showError(message) {
  historyEl.innerHTML = '';
  const error = document.createElement('p');
  error.className = 'memory-empty';
  error.textContent = message;
  historyEl.append(error);
}

dateSelect.addEventListener('change', () => loadDate(dateSelect.value));
$('#tokenForm').addEventListener('submit', event => {
  event.preventDefault();
  page.setToken($('#tokenInput').value);
  $('#tokenDialog').close();
  boot();
});

boot();
