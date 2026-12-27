const $ = selector => document.querySelector(selector);
const page = globalThis.OpenIcePage;
const askToken = () => { if (!$('#tokenDialog').open) $('#tokenDialog').showModal(); };

async function loadInnerWorld() {
  try {
    await page.introduce(askToken);
    const state = await (await page.request('/api/debug/inner-world', {}, askToken)).json();
    $('#affinity').textContent = `${state.affinityPercent}%`;
    $('#affinityBar').style.width = `${Math.max(0, Math.min(100, state.affinityPercent))}%`;
    $('#relationship').textContent = state.relationship;
    $('#updatedAt').textContent = `最后变化：${page.dateTime(state.updatedAt)}`;
  } catch (error) {
    if (error.message !== '需要访问口令') {
      $('#affinity').textContent = '读取失败';
      $('#relationship').textContent = '读取失败';
    }
  }
}

$('#tokenForm').addEventListener('submit', event => {
  event.preventDefault();
  page.setToken($('#tokenInput').value);
  $('#tokenDialog').close();
  loadInnerWorld();
});

loadInnerWorld();
