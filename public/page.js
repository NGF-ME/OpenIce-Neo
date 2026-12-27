// What every page after setup shares: the access token, requests, the AI's name, and dates in the
// configured timezone. A classic script; it only defines globalThis.OpenIcePage.
//
// Elements that carry the name have it as a template: data-name="{name}的内心世界". Until the name is
// known the page shows the neutral text written in the HTML. The name is the user's own input, so it is
// only ever put in as text.
globalThis.OpenIcePage = (() => {
  const TOKEN = 'openice-token';
  let token = localStorage.getItem(TOKEN) || '';
  let name = '';
  let timeZone;                       // undefined: the browser's own, until the state says otherwise

  function setToken(value) {
    token = value;
    localStorage.setItem(TOKEN, token);
  }

  // fetch with the token. A 401 calls needToken() (the page opens its dialog); errors carry httpStatus.
  async function request(path, options = {}, needToken = () => {}) {
    options.headers = { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(options.headers || {}) };
    const response = await fetch(path, options);
    if (response.status === 401) {
      needToken();
      throw new Error('需要访问口令');
    }
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      if (body.error === 'setup_required') location.replace('/setup.html');
      const error = new Error(body.message || body.error || `HTTP ${response.status}`);
      error.httpStatus = response.status;
      throw error;
    }
    return response;
  }

  // Take the name and the timezone from /api/state.
  function adopt(state) {
    if (typeof state?.timezone === 'string' && state.timezone !== timeZone) {
      try { new Intl.DateTimeFormat('en-US', { timeZone: state.timezone }); timeZone = state.timezone; } catch { /* keep the browser's */ }
    }
    if (typeof state?.persona_name !== 'string' || !state.persona_name || state.persona_name === name) return;
    name = state.persona_name;
    for (const el of document.querySelectorAll('[data-name]')) el.textContent = withName(el.getAttribute('data-name'));
  }
  // For the read-only pages, which need nothing else from the state.
  const introduce = async needToken => adopt(await (await request('/api/state', {}, needToken)).json());

  const withName = template => template.replaceAll('{name}', () => name);

  // --- dates, as seen in the configured timezone ---
  const format = (value, options, locale = []) => new Intl.DateTimeFormat(locale, { ...options, ...(timeZone ? { timeZone } : {}) }).format(new Date(value));
  function parts(value) {
    const found = {};
    const formatter = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
      hourCycle: 'h23', ...(timeZone ? { timeZone } : {}) });
    for (const { type, value: text } of formatter.formatToParts(new Date(value))) found[type] = text;
    const [year, month, day] = [found.year, found.month, found.day].map(Number);
    // number: whole days since 1970 of that calendar day, to count days apart.
    return { year, month, day, clock: `${found.hour}:${found.minute}`, number: Date.UTC(year, month - 1, day) / 86_400_000 };
  }
  const dateTime = value => format(value, { dateStyle: 'medium', timeStyle: 'medium' });
  const dateOnly = value => format(value, { year: 'numeric', month: 'short', day: 'numeric' });
  // A calendar day "YYYY-MM-DD" from the server is already a day; no timezone may shift it.
  const dayTitle = date => new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })
    .format(new Date(`${date}T00:00:00Z`));

  return { token: () => token, setToken, request, adopt, introduce, name: () => name, withName, parts, dateTime, dateOnly, dayTitle };
})();
