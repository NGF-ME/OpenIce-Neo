// Chat album: every picture and recording from the chat, grouped by day, newest first.
//   GET /api/album/dates      -> { dates: [{ date, count }] }   (same shape and same days as /api/history/dates)
//   GET /api/album?date=      -> { date, attachments: [{ id, kind, mime, bytes, seconds?, message_id, created_at, in_context }] }
const $ = selector => document.querySelector(selector);
const albumEl = $('#album');
const page = globalThis.OpenIcePage;
const kit = globalThis.OpenIceAttachments;
const media = kit?.createStore(id => api(`/api/attachments/${encodeURIComponent(id)}`).then(response => response.blob()));
let openViewer = null;
let dates = [];
let shownDays = 0;
// What a picture or recording that has left the context window says on its corner.
const FORGOTTEN_LABEL = '已过期';
const DAYS_PER_LOAD = 5;

const askToken = () => { if (!$('#tokenDialog').open) $('#tokenDialog').showModal(); };
const api = (path, options) => page.request(path, options, askToken);

function say(text) {
  albumEl.innerHTML = '';
  const line = document.createElement('p');
  line.className = 'memory-empty';
  line.textContent = text;
  albumEl.append(line);
}

async function boot() {
  try {
    if (!kit) return;
    // Pictures sent earlier stay here even when the present model service takes none.
    await page.introduce(askToken);
    ({ dates } = await (await api('/api/album/dates')).json());
    albumEl.innerHTML = '';
    shownDays = 0;
    if (!dates.length) return say('还没有发过图片或语音。');
    await more();
  } catch (error) {
    if (!error.message.includes('口令')) say(error.message);
  }
}

// Days are loaded a few at a time; a button at the end brings the earlier ones.
async function more() {
  $('#more')?.remove();
  for (const { date, count } of dates.slice(shownDays, shownDays + DAYS_PER_LOAD)) {
    const { attachments } = await (await api(`/api/album?date=${encodeURIComponent(date)}`)).json();
    albumEl.append(day(date, count, attachments || []));
    shownDays++;
  }
  if (shownDays < dates.length) {
    const button = document.createElement('button');
    button.type = 'button';
    button.id = 'more';
    button.className = 'more-days';
    button.textContent = '更早的';
    button.addEventListener('click', () => { void more().catch(error => { if (!error.message.includes('口令')) say(error.message); }); });
    albumEl.append(button);
  }
}

function day(date, count, items) {
  const section = document.createElement('section');
  section.className = 'album-day';
  const head = document.createElement('h2');
  head.textContent = page.dayTitle(date);
  if (Number.isFinite(count)) {
    const number = document.createElement('span');
    number.className = 'album-count';
    number.textContent = `${count} 个`;
    head.append(number);
  }
  const back = document.createElement('a');
  back.className = 'text-link';
  back.href = `/history.html?date=${encodeURIComponent(date)}`;
  back.textContent = '回到那天的聊天';
  const bar = document.createElement('div');
  bar.className = 'album-day-bar';
  bar.append(head, back);
  const grid = document.createElement('div');
  grid.className = 'album-grid';
  const sounds = document.createElement('div');
  sounds.className = 'album-sounds';
  for (const item of items) (item.kind === 'audio' ? sounds : grid).append(tile(item, date));
  section.append(bar, ...[grid, sounds].filter(part => part.children.length));
  return section;
}

function tile(item, date) {
  const box = document.createElement('figure');
  box.className = `album-item ${item.kind}${item.in_context === false ? ' forgotten' : ''}`;
  if (item.kind === 'image') {
    const thumb = document.createElement('button');
    thumb.type = 'button';
    thumb.className = 'thumb';
    thumb.setAttribute('aria-label', '看大图');
    const image = document.createElement('img');
    image.alt = '图片';
    image.addEventListener('error', () => { thumb.classList.add('missing'); thumb.textContent = '图片打不开'; });
    thumb.append(image);
    media.acquire(item.id).then(url => {
      image.src = url;
      thumb.addEventListener('click', () => (openViewer ||= kit.viewer($('#viewer')))(url));
    }, () => { thumb.classList.add('missing'); thumb.textContent = '图片取不到'; });
    box.append(thumb);
  } else {
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.preload = 'metadata';
    media.acquire(item.id).then(url => { audio.src = url; }, () => { audio.replaceWith(Object.assign(document.createElement('span'),
      { className: 'missing', textContent: '音频取不到' })); });
    box.append(audio);
  }
  if (item.in_context === false) {
    const badge = document.createElement('span');
    badge.className = 'forgot';
    badge.textContent = FORGOTTEN_LABEL;
    box.append(badge);
  }
  const caption = document.createElement('figcaption');
  const link = document.createElement('a');
  link.href = `/history.html?date=${encodeURIComponent(date)}`;
  link.textContent = clock(item.created_at) + (item.kind === 'audio' && item.seconds != null ? ` · ${kit.formatSeconds(item.seconds)}` : '');
  link.title = '回到那天的聊天';
  caption.append(link);
  box.append(caption);
  return box;
}

function clock(value) {
  return Number.isFinite(Date.parse(value)) ? page.parts(value).clock : '';
}

$('#tokenForm').addEventListener('submit', event => {
  event.preventDefault();
  page.setToken($('#tokenInput').value);
  $('#tokenDialog').close();
  boot();
});

boot();
