const $ = selector => document.querySelector(selector);
const memoriesEl = $('#memories');
const page = globalThis.OpenIcePage;
let pendingForget = null;
let forgetStep = 0;

const askToken = () => { if (!$('#tokenDialog').open) $('#tokenDialog').showModal(); };
const api = (path, options) => page.request(path, options, askToken);

async function loadMemories() {
  try {
    await page.introduce(askToken);
    const { memories } = await (await api('/api/memories')).json();
    renderMemories(memories);
  } catch (error) {
    if (!error.message.includes('口令')) memoriesEl.innerHTML = `<p class="memory-empty">${escapeHtml(error.message)}</p>`;
  }
}

function renderMemories(memories) {
  memoriesEl.innerHTML = '';
  if (!memories.length) {
    memoriesEl.innerHTML = '<p class="memory-empty">还没聊出什么值得记住的。</p>';
    return;
  }
  for (const item of memories) {
    const card = document.createElement('article');
    card.className = 'memory-card';
    const date = page.dateOnly(item.updated_at);
    card.innerHTML = `<div class="memory-card-head"><b>${escapeHtml(item.category)}</b><span>置信度 ${Math.round(item.confidence * 100)}%</span><time>${escapeHtml(date)}</time><button type="button" aria-label="删除这条记忆">×</button></div><p>${escapeHtml(item.value)}</p><i style="--confidence:${item.confidence}"></i>`;
    card.querySelector('button').addEventListener('click', () => beginForget(item, card));
    memoriesEl.append(card);
  }
}

function beginForget(item, card) {
  pendingForget = { item, card };
  forgetStep = 1;
  showForgetDialog();
}

function showForgetDialog() {
  const { item } = pendingForget;
  $('#forgetTitle').textContent = forgetStep === 1 ? '第一次确认' : '第二次确认';
  $('#forgetText').textContent = forgetStep === 1
    ? `确定删除“${item.value}”吗？它会从正在使用的记忆中移走。`
    : `再次确认：真的要删除“${item.value}”吗？之后只能从“已删除的记忆”页面恢复。`;
  $('#forgetDialog').showModal();
}

$('#cancelForget').addEventListener('click', () => {
  $('#forgetDialog').close();
  pendingForget = null;
  forgetStep = 0;
});

$('#confirmForget').addEventListener('click', async () => {
  if (!pendingForget) return;
  if (forgetStep === 1) {
    $('#forgetDialog').close();
    forgetStep = 2;
    setTimeout(showForgetDialog, 120);
    return;
  }
  const button = $('#confirmForget');
  button.disabled = true;
  try {
    await api(`/api/memories/${pendingForget.item.id}/forget`, { method: 'POST' });
    pendingForget.card.remove();
    if (!memoriesEl.children.length) renderMemories([]);
    $('#forgetDialog').close();
    pendingForget = null;
    forgetStep = 0;
  } catch (error) { alert(error.message); }
  finally { button.disabled = false; }
});

$('#tokenForm').addEventListener('submit', event => {
  event.preventDefault();
  page.setToken($('#tokenInput').value);
  $('#tokenDialog').close();
  loadMemories();
});

function escapeHtml(value) {
  const node = document.createElement('div');
  node.textContent = String(value);
  return node.innerHTML;
}

loadMemories();
