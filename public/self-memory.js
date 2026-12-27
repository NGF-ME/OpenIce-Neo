const $ = selector => document.querySelector(selector);
const page = globalThis.OpenIcePage;
const askToken = () => { if (!$('#tokenDialog').open) $('#tokenDialog').showModal(); };

function cell(row, value) {
  const element = document.createElement('td');
  element.textContent = value == null ? '—' : String(value);
  row.append(element);
}

function showFacts(facts) {
  const body = $('#facts');
  body.replaceChildren();
  for (const fact of facts) {
    const row = document.createElement('tr');
    if (fact.deleted_at) row.className = 'deleted';
    cell(row, `${fact.deleted_at ? '已删除' : '有效'} · ${fact.category}`);
    cell(row, fact.fact_key);
    cell(row, fact.value);
    cell(row, fact.confidence);
    cell(row, fact.evidence);
    const times = document.createElement('td');
    for (const [label, value] of [['创建', fact.created_at], ['更新', fact.updated_at], ['删除', fact.deleted_at]]) {
      if (!value) continue;
      const line = document.createElement('small');
      line.textContent = `${label}：${page.dateTime(value)}`;
      times.append(line);
    }
    row.append(times);
    body.append(row);
  }
  $('#status').textContent = facts.length ? `共 ${facts.length} 条，包括已删除的记忆。` : '还没有记录她关于自己的稳定事实。';
}

async function loadFacts() {
  try {
    await page.introduce(askToken);
    const data = await (await page.request('/api/debug/self-memory', {}, askToken)).json();
    showFacts(data.facts || []);
  } catch (error) {
    $('#status').textContent = error.message.includes('口令') ? '需要访问口令。' : '读取失败，请稍后再试。';
  }
}

$('#tokenForm').addEventListener('submit', event => {
  event.preventDefault();
  page.setToken($('#tokenInput').value);
  $('#tokenDialog').close();
  loadFacts();
});

loadFacts();
