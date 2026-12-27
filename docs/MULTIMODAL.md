# 多模态接入指南

多模态，指看图片和听语音。**默认只适配 Gemini**：选了推荐的 Gemini，图片和语音直接可用，不用看这篇。

选“自己的 API”时，默认只收发文字，网页上没有添加图片的入口。想打开它，有三条路：

| 你的情况 | 走哪条路 | 要写代码吗 |
|---|---|---|
| 你的模型能看图，而且接口用 OpenAI 的 `image_url` / `input_audio` 格式 | [第一条](#第一条路服务本身就能看图) | 不用 |
| 聊天的模型看不了图，但另有一个能看图的服务（可以是 Gemini） | [第二条](#第二条路让另一个服务描述图片) | 不用 |
| 能看图的服务，接口格式和上面都不同 | [第三条](#第三条路写一个新适配器) | 要 |

命令都在程序所在的文件夹里运行。动手前先备份 `data/inference.json`。用 Docker 时，这个文件在容器的 `/app/data/` 里，命令前加 `docker compose exec openice`。

## 图片和语音在程序里怎么走

1. 网页把图片缩到长边不超过 1600 像素、转成 JPEG，把音频转成 16 kHz 单声道 WAV，然后上传。
2. 服务器按文件内容核对类型，存进 `data/attachments/`。只收 JPEG、PNG、WebP 和 PCM 编码的 WAV。图片每张最多 3 MB，每条消息最多 4 张；音频最多 8 MB、260 秒，每条消息一个。
3. 看 `data/inference.json` 里各服务的 `input_modalities`，它写明这个服务能收什么，可以是 `"image"`、`"audio"` 或两个都写：
   - `reply` 用的服务能收：直接发送原件。
   - `reply` 收不了，但 `perception` 能收：先让 `perception` 写一段描述（图片 60 字以内，语音 380 字以内），`reply` 只看到描述，例如 `[图片：一只猫坐在桌上。]`。
   - 两个都收不了：上传入口关闭。以前留下的图片显示为 `[图片]`，不影响聊天。

`input_modalities` 要如实填写。写了却收不了，带图的那次回复会失败。

## 第一条路：服务本身就能看图

程序发送的格式如下。图片是 `data:` 地址，不是网址；语音总是 WAV：

```json
{ "role": "user", "content": [
  { "type": "text", "text": "[21:05] 你看这个" },
  { "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,..." } }
] }
```

```json
{ "type": "input_audio", "input_audio": { "data": "...", "format": "wav" } }
```

服务商的文档里有这种写法，就可以走这条路。

1. 先在设置页选“自己的 API”，完成设置，确认文字聊天正常。
2. 打开 `data/inference.json`，在 `endpoints.custom` 里加一行。只能看图就写 `["image"]`，还能听语音就写 `["image", "audio"]`：

   ```json
   "input_modalities": ["image"],
   ```

3. 新建 `setup.json`。服务在外部时，要写上你同意把图片也发到这个地址；在本机时写 `{}`：

   ```json
   { "consent": { "send_chat_to": "https://api.example.com" } }
   ```

4. 检查并生效。程序正在运行时，几秒内自动换用：

   ```
   node scripts/setup.mjs --config setup.json --test
   ```

5. 刷新网页，输入框旁边会出现“+”。发一张图，问问图里有什么。

`--test` 只测文字和填表，不测图片，所以第 5 步要自己试。

**上下文不够用时**：程序默认给每张图预留 4096 个 token。知道模型的实际用量时，在 `data/model-profile.json` 里加上：

```json
"media_tokens": { "image": 1024, "audio_per_second": 40 }
```

宁可多留，不要少留。

## 第二条路：让另一个服务描述图片

聊天仍用原来的模型，图片交给另一个服务看。代价是她只知道描述，看不到画面里的其他细节。

1. 需要密钥的话，存成单独的文件。必须在 `secrets/` 里，不能放在 `data/` 里：

   ```powershell
   Read-Host '粘贴密钥' | Set-Content -NoNewline secrets\vision-key
   ```

   ```bash
   read -rs KEY && (umask 077; printf %s "$KEY" > secrets/vision-key); unset KEY
   ```

2. 在 `data/inference.json` 的 `endpoints` 里加一个 `vision`，在 `roles` 里加一行 `perception`。其余不动。`api_key_file` 必须是完整路径，Windows 的反斜杠要写成两个，例如 `C:\\OpenIce-Neo\\secrets\\vision-key`；容器里是 `/app/secrets/vision-key`。

   用 OpenAI 兼容的服务：

   ```json
   "vision": {
     "adapter": "openai",
     "base_url": "https://vision.example.com/v1",
     "model": "服务商给的模型名",
     "profile": "generic",
     "structured": "none",
     "copy_penalty": "none",
     "api_key_file": "/完整路径/secrets/vision-key",
     "input_modalities": ["image"],
     "timeouts": { "headers_ms": 120000, "body_idle_ms": 120000, "total_ms": 300000 }
   }
   ```

   或者用 Gemini：

   ```json
   "vision": {
     "adapter": "gemini",
     "base_url": "https://generativelanguage.googleapis.com/v1beta",
     "model": "gemini-flash-latest",
     "profile": "gemini",
     "thinking_level": "low",
     "reasoning_reserve_tokens": 2048,
     "api_key_file": "/完整路径/secrets/vision-key",
     "input_modalities": ["image", "audio"],
     "timeouts": { "headers_ms": 120000, "body_idle_ms": 120000, "total_ms": 300000 }
   }
   ```

   分工：

   ```json
   "perception": ["vision"]
   ```

   局域网里的服务用 `http://` 时，另加 `"network": "lan"`。

3. 新建 `setup.json`，写上你同意把图片发到新地址，然后检查并生效：

   ```json
   { "consent": { "send_chat_to": "https://vision.example.com" } }
   ```

   ```
   node scripts/setup.mjs --config setup.json --test
   ```

4. 刷新网页，发一张图试试。描述失败时聊天照常进行，只是她只看到 `[图片]`，不知道图里有什么；不会再补描述。

描述用的提示词在 `src/prompts/perception-image.md` 和 `src/prompts/perception-audio.md`。

**两件事要记住**：以后打开设置页，第 2 步选“保持现在的服务”，否则这些改动会被覆盖。重新设置时，`vision` 用的密钥不会被改动。

## 第三条路：写一个新适配器

适配器把程序内部的格式翻译成某个服务的格式，再把回答翻译回来。现有的两个可以作参考：`src/gemini-client.mjs` 和 `src/openai-client.mjs`。

建议先只让它负责 `perception`（按第二条路配置）。这样最简单：不用流式输出，不用填表。下面的例子假设有一个这样的接口：

- 地址 `POST /generate`，密钥放在请求头 `x-api-key`；
- 系统提示是单独的 `system` 字段；
- 图片写成 `{ "type": "image", "format": "image/png", "base64": "..." }`；
- 回答是 `{ "text": "...", "finish": "stop" }`，流式时拆成多个这样的事件。

换成真实的服务时，按它的文档改，不要照抄这些字段名。

### 1. 要实现的函数

新建 `src/example-client.mjs`，导出一个函数，它返回 `call` 和 `health`：

```js
// 示例：一个把系统提示、图片都放在自己字段里的接口。
import { createInferenceRequest } from './inference-http.mjs';

export function createExampleClient({ endpoint, getKey }) {
  // 第三个参数把密钥变成请求头；第四个参数：流式回复是否以 "data: [DONE]" 结尾。
  const request = createInferenceRequest(endpoint, getKey, key => ({ 'x-api-key': key }), false);

  async function call({ messages, schema, stream, options, signal }) {
    if (schema) return { ok: false, error: { code: 'INFER_SCHEMA' } };   // 这个接口不会按格式填表
    const system = messages.filter(message => message.role === 'system').map(message => message.content).join('\n\n');
    const turns = messages.filter(message => message.role !== 'system').map(message => ({
      role: message.role,
      content: [{ type: 'text', text: message.content },
        ...(message.media ?? []).map(item => ({ type: 'image', format: item.mime, base64: item.data }))]
    }));
    const body = { model: endpoint.model, system, messages: turns, stream, temperature: options.temperature,
      max_tokens: options.num_predict + (endpoint.reasoning_reserve_tokens ?? 0) };
    const response = await request('/generate', body, { signal });
    if (!response.ok) return response;                                    // 错误码已经归好类，原样交回去

    let text = '', finish = null, usage = {};
    for (const event of response.events ?? [response.json]) {             // 流式是 events，非流式是 json
      if (typeof event.text === 'string') text += event.text;
      finish = event.finish ?? finish;
      usage = event.usage ?? usage;
    }
    if (!text) return { ok: false, error: { code: 'INFER_BAD_JSON' }, timings: response.timings };
    return { ok: true, text, done: true, doneReason: finish === 'length' ? 'length' : 'stop', timings: response.timings,
      tokens: { prompt_eval_count: usage.input ?? null, eval_count: usage.output ?? null } };
  }

  async function health() {
    const response = await request('/models/' + encodeURIComponent(endpoint.model), null, { method: 'GET' });
    return response.ok ? { ok: true, json: { data: [{ id: endpoint.model }] } } : response;
  }
  return { call, health };
}
```

`createInferenceRequest` 负责连接、超时、取消、读流式数据和归类错误，不要自己写。它的第三个参数把密钥变成请求头；第四个参数表示流式数据是否以 `data: [DONE]` 结尾，没有这个结尾就填 `false`。

### 2. 收到的数据

`call` 收到一个对象：

| 字段 | 内容 |
|---|---|
| `messages` | 列表，每项是 `{ role, content, media? }`。`role` 是 `system`、`user` 或 `assistant`，`content` 总是字符串。可能连续出现几条 `user`，服务不接受时要合并 |
| `messages[].media` | 列表，每项是 `{ kind, mime, data, seconds? }`。`kind` 是 `image` 或 `audio`；`data` 是 base64，不带 `data:` 前缀。只会出现这个服务的 `input_modalities` 里写了的种类 |
| `options` | `temperature` 和 `num_predict`（回答最多多少 token），可能还有 `top_p`、`presence_penalty`。来自模型档案，服务不支持的可以不用 |
| `stream` | 是否流式。`reply` 总是流式 |
| `schema` | 要求按这个 JSON Schema 回答，或者 `null`。做不到就返回错误码 `INFER_SCHEMA` |
| `role` | 分工的名称，例如 `perception` |
| `signal` | 取消信号，原样交给 `request` |

`health` 不收参数，用来看服务在不在，成功时返回 `{ ok: true, json: { data: [{ id: 模型名 }] } }`。只有负责 `reply` 时才用得到。

### 3. 返回的结构

成功：

```js
{ ok: true, text: '回答', done: true, doneReason: 'stop',   // 因为太长被截断时是 'length'
  timings: response.timings,
  tokens: { prompt_eval_count: 120, eval_count: 30 } }      // 不知道就填 null
```

失败：

```js
{ ok: false, error: { code: 'INFER_BAD_JSON' }, timings: response.timings }
```

- `text` 里不能有思考过程，只放说给用户听的话。
- **不要把服务返回的错误原文、请求内容或密钥放进结果或日志。**
- 不要自己重试。连不上、超时、429 和 5xx 时，程序会按 `roles` 换下一个服务。

### 4. 注册

三处，都很短：

**`src/inference-port.mjs`**：引入新文件；创建客户端时加上它；让它和 `gemini` 一样直接收到上面的数据。

```js
import { createExampleClient } from './example-client.mjs';
```

```js
// 原来：(ep.adapter === 'gemini' ? createGeminiClient : createOpenAIClient)({ … })
({ gemini: createGeminiClient, example: createExampleClient }[ep.adapter] ?? createOpenAIClient)({ … })
```

```js
// 原来：ep.adapter === 'gemini' ? await client.call({ …
ep.adapter !== 'openai' ? await client.call({ …
```

**`src/inference-config.mjs`**：在 `validateEndpoint` 里，把名字加进允许的列表。

```js
if (!['openai', 'gemini', 'example'].includes(ep.adapter)) …
```

**`data/inference.json`**：按第二条路配置，`adapter` 写 `"example"`，`profile` 写 `"generic"`。

配置检查把新适配器当作 OpenAI 兼容的服务，所以 `structured` 和 `copy_penalty` 两项仍要写成 `"none"`。

然后运行 `node scripts/setup.mjs --config setup.json`，**不要加 `--test`**：连接测试只认识 Gemini 和 OpenAI 两种格式，对新适配器会误报失败。需要的话，在 `src/setup/probe.mjs` 的 `testInference` 里给它加一个分支。

### 5. 测试怎么写

测试用本机的假服务，不连真实服务，不用真实密钥。`tests/` 只在源码仓库里有，用发行包的先 `git clone` 源码，在那里改。新建 `tests/example-client.test.mjs`：

```js
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { loadProfiles, validateInferenceConfig } from '../src/inference-config.mjs';
import { createInferencePort } from '../src/inference-port.mjs';

const dataDir = mkdtempSync(join(tmpdir(), 'openice-test-'));      // 空目录：只有自带的模型档案
const profiles = loadProfiles(dataDir);
after(() => rmSync(dataDir, { recursive: true, force: true }));

async function fakeService(t, answer) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    req.setEncoding('utf8');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({ url: req.url, key: req.headers['x-api-key'], body: raw ? JSON.parse(raw) : null });
    answer(res, requests.at(-1));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

function portFor(url, roles = {}) {
  const timeouts = { headers_ms: 2000, body_idle_ms: 2000, total_ms: 5000 };
  const common = { base_url: url, model: 'test-model', profile: 'generic', structured: 'none', copy_penalty: 'none', timeouts };
  const config = validateInferenceConfig({ schema_version: 1,
    endpoints: { text: { adapter: 'openai', ...common }, vision: { adapter: 'example', ...common, api_key_env: 'EXAMPLE_KEY', input_modalities: ['image'] } },
    roles: { reply: ['text'], proactive: ['text'], appraisal: ['text'], grounding: ['text'], extraction: ['text'], perception: ['vision'], ...roles } }, profiles);
  return createInferencePort({ config, profiles, dataDir, env: { EXAMPLE_KEY: 'fake-key' }, logger: { log() {}, error() {} } });
}
const picture = { kind: 'image', mime: 'image/png', data: Buffer.from('fake').toString('base64') };
const messages = [{ role: 'system', content: '描述画面。' }, { role: 'user', content: '描述附件。', media: [picture] }];

test('图片按这个服务的格式发出，回答读得出来', async t => {
  const service = await fakeService(t, res => res.end(JSON.stringify({ text: '一只猫。', finish: 'stop' })));
  const result = await portFor(service.url).call('perception', { messages });
  assert.equal(result.ok, true);
  assert.equal(result.text, '一只猫。');
  const [{ url, key, body }] = service.requests;
  assert.equal(url, '/generate');
  assert.equal(key, 'fake-key');
  assert.equal(body.system, '描述画面。');
  assert.deepEqual(body.messages[0].content[1], { type: 'image', format: 'image/png', base64: picture.data });
});

test('流式回复会拼成一整段', async t => {
  const service = await fakeService(t, res => res.end('data: {"text":"一只"}\n\ndata: {"text":"猫。","finish":"stop"}\n\n'));
  const result = await portFor(service.url, { reply: ['vision'] }).call('reply', { messages, stream: true });
  assert.equal(result.text, '一只猫。');
  assert.equal(result.doneReason, 'stop');
});

test('服务出错时只留下错误码，不带出对方的原文和密钥', async t => {
  const service = await fakeService(t, res => { res.writeHead(500); res.end('fake-key 出错了'); });
  const result = await portFor(service.url).call('perception', { messages });
  assert.equal(result.error.code, 'INFER_HTTP_500');
  assert.ok(!JSON.stringify(result).includes('fake-key'));
});
```

运行：

```
node --test tests/example-client.test.mjs
npm test
```

至少覆盖这几件事：图片按对方的格式发出；回答能读出来；出错时结果里没有对方的原文和密钥；负责 `reply` 时，流式回答能拼完整。

### 6. 让它负责聊天

确认看图没问题后，可以把 `reply` 和 `proactive` 也指给它。这时 `profile` 要换成符合这个模型的档案：把 `data/model-profile.json` 里的 `context_window_tokens` 改成模型的实际值，`profile` 写 `"custom"`。

`appraisal`、`grounding`、`extraction` 三项要按 JSON Schema 填表。适配器做不到时，留给 OpenAI 兼容的服务。

## 完成后的检查

- [ ] 改过代码时，在源码仓库里运行 `npm test`，全部通过。
- [ ] 输入框旁边出现“+”，并且只出现支持的种类。
- [ ] 发一张有明显内容的图，她说得出图里有什么。
- [ ] 停掉看图的服务再发一张，聊天照常进行（第二、三条路）。
- [ ] 用户同意过把图片发到新地址。
