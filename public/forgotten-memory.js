const $ = selector => document.querySelector(selector);
const memoriesEl = $('#memories');
const page = globalThis.OpenIcePage;

const askToken = () => { if (!$('#tokenDialog').open) $('#tokenDialog').showModal(); };
const api = (path, options) => page.request(path, options, askToken);

async function loadMemories() {
  try {
    await page.introduce(askToken);
    const { memories } = await (await api('/api/memories/deleted')).json();
    renderMemories(memories);
  } catch (error) {
    if (!error.message.includes('口令')) showEmpty(error.message);
  }
}

function renderMemories(memories) {
  memoriesEl.innerHTML = '';
  if (!memories.length) return showEmpty('这里还没有已删除的记忆。');
  for (const item of memories) {
    const card = document.createElement('article');
    card.className = 'memory-card forgotten-card';
    const date = page.dateOnly(item.deleted_at);
    const head = document.createElement('div');
    head.className = 'memory-card-head';
    const category = document.createElement('b');
    category.textContent = item.category;
    const confidence = document.createElement('span');
    confidence.textContent = '置信度 0%';
    const time = document.createElement('time');
    time.textContent = date;
    const restore = document.createElement('button');
    restore.type = 'button';
    restore.className = 'restore-memory';
    restore.textContent = '恢复';
    const value = document.createElement('p');
    value.textContent = item.value;
    head.append(category, confidence, time, restore);
    card.append(head, value);
    restore.addEventListener('click', async () => {
      restore.disabled = true;
      try {
        await api(`/api/memories/${item.id}/restore`, { method: 'POST' });
        card.remove();
        if (!memoriesEl.children.length) showEmpty('这里还没有已删除的记忆。');
      } catch (error) { alert(error.message); }
      finally { restore.disabled = false; }
    });
    memoriesEl.append(card);
  }
}

function showEmpty(text) {
  memoriesEl.innerHTML = '';
  const message = document.createElement('p');
  message.className = 'memory-empty';
  message.textContent = text;
  memoriesEl.append(message);
}

$('#tokenForm').addEventListener('submit', event => {
  event.preventDefault();
  page.setToken($('#tokenInput').value);
  $('#tokenDialog').close();
  loadMemories();
});

loadMemories();
