# API 说明

用程序收发消息的接口。格式与 OpenAI 的 Chat Completions 兼容，多数支持“自定义 OpenAI 地址”的客户端可以直接用。

先知道三件事：

- **只有一段对话。** 网页和 API 共用。请求里带的历史记录和 `system` 消息不会使用，只取最后一条 `user` 消息；前文由服务器自己记着。
- **发出去的每条消息都是真的聊天。** 它会留在聊天记录里，也可能变成记忆。不要用它做测试。
- **她会主动发消息。** 想收到这些消息，要定期查询 `GET /v1/messages`。

## 地址

| 端口 | 默认 | 提供什么 |
|---|---|---|
| 网页端口 | `http://127.0.0.1:3000` | 网页、[给程序用的接口](#给程序用的接口)、[网页自己用的接口](#网页自己用的接口) |
| API 端口 | `http://127.0.0.1:3001` | 只有给程序用的接口 |

在客户端里填：API 地址 `http://127.0.0.1:3001/v1`；密钥填访问口令，没有设口令时随便填；模型名随便填，实际使用设置里选定的模型。

设置完成之前，API 端口不打开，网页端口的接口返回 `503` 和 `{ "error": "setup_required" }`。

## 访问口令

设了口令时，每个请求都要带上：

```
Authorization: Bearer 访问口令
```

口令不对或没带，返回 `401`。不需要口令的只有网页文件和头像。

没有设口令时，能连到这个地址的程序都可以使用。为了挡住恶意网站，有两条限制，不符合时返回 `403`：

- 请求的域名必须是 `localhost`、IP 地址、不带点的主机名、`.local` 结尾的名字，或者 `allowed_hosts` 里登记过的域名。
- 不接受其他网站的网页发来的请求。

设了口令时，其他网站的网页可以调用给程序用的接口（允许跨域），因为它们不知道口令就拿不到内容。

## 给程序用的接口

两个端口都有。`POST` 的内容是 JSON，`Content-Type` 必须是 `application/json`，否则返回 `415`。

### `POST /v1/chat/completions`

发一条消息，等到回复。

```bash
# macOS / Linux
curl http://127.0.0.1:3001/v1/chat/completions \
  -H "Authorization: Bearer $(cat secrets/access-token)" \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"在忙吗"}]}'
```

```powershell
# Windows PowerShell
$headers = @{ Authorization = "Bearer $(Get-Content -Raw secrets\access-token)" }
$body = '{"messages":[{"role":"user","content":"在忙吗"}]}'
$reply = Invoke-RestMethod http://127.0.0.1:3001/v1/chat/completions -Method Post -Headers $headers -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body))
$reply.choices[0].message.content
```

没有设口令时，去掉 `Authorization` 那一行（PowerShell 去掉 `-Headers $headers`）。

| 字段 | 说明 |
|---|---|
| `messages` | 必填。只用最后一条 `user` 消息，最多 8000 字。`content` 可以是字符串，也可以是分段列表，此时只取里面的文字，图片会被忽略 |
| `stream` | 默认 `false` |
| `model` 和其他字段 | 忽略 |

返回：

```json
{
  "id": "chatcmpl-…",
  "object": "chat.completion",
  "created": 1767000000,
  "model": "gemini-flash-latest",
  "choices": [{ "index": 0, "message": { "role": "assistant", "content": "刚闲下来，怎么啦？" }, "finish_reason": "stop" }],
  "usage": { "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0 }
}
```

- `usage` 总是 0，用量请到服务商那里看。
- `"stream": true` 时按 SSE 格式返回，以 `data: [DONE]` 结束。回复是写完、检查过才发出的，所以**会一次到齐，不是逐字出现**。等待期间每 15 秒发一行 `: waiting`，用来保持连接。
- 同一时间只写一个回复，后来的请求会排队，所以等待时间可能较长。
- 失败时返回 `502`，**这条消息不会保存**，需要重发。流式时，错误写在一条 `data: {"error":…}` 里，后面没有 `[DONE]`。
- 没有去重。同一个请求发两次，就是两条消息。需要去重和自动重试时，用 [`POST /api/chat`](#post-apichat)。

### `GET /v1/messages?after_id=编号`

读取某条之后的消息，包括她主动发来的。每次最多 100 条，从旧到新。`after_id` 不写时从头开始。

```json
{
  "messages": [
    { "id": 41, "role": "assistant", "content": "你今天是不是又忘了吃午饭", "created_at": "2026-12-27T04:10:00.000Z", "request_id": null }
  ],
  "next_after_id": 41
}
```

把返回的 `next_after_id` 当作下一次的 `after_id`，直到 `messages` 为空。之后隔一段时间再查，例如每 30 秒。时间是 UTC。

### `GET /v1/models`

列出一个模型：设置里选定的那个。

### `GET /api/health`

问模型服务在不在、认不认识设置里的模型。正常时返回 `200` 和 `"ok": true`，否则返回 `503` 和 `"ok": false`。

有的服务不提供模型列表，这时会显示不正常，但聊天可以用。

### `GET /docs`、`GET /openapi.json`

这份说明，和给机器读的接口描述。API 端口的 `GET /` 返回这些地址的索引。

## 网页自己用的接口

只在网页端口上有，不能跨域使用。它们会随网页一起变化，升级后可能不同。

### `POST /api/chat`

网页发消息用的接口。和上面那个相比，它能发图片和语音，能避免重复发送，失败后会自动重试。

```json
{ "message": "你看这个", "request_id": "0f8b5f0e-7a35-4a52-9d2e-6c1b1f0a9e77", "attachments": ["att_…"] }
```

| 字段 | 说明 |
|---|---|
| `message` | 最多 8000 字。有附件时可以为空 |
| `request_id` | 16 到 80 位的字母、数字、连字符，每条消息用一个新的，例如 UUID。同一个编号不会回复两次。有附件时必填；没有它，排不了队，也不会重试 |
| `attachments` | 先用 `POST /api/attachments` 上传得到的编号。最多 4 张图片，或者 1 段语音，不能混发，合计不超过 8 MB |

正在写别的回复时，返回 `202` 和 `{ "type": "ack", "status": "queued", … }`：消息已经保存，会和其他排队的消息一起回复，结果从 `GET /api/state` 里看。

否则返回 `200`，内容是一行一个 JSON：

| `type` | 含义 |
|---|---|
| `heartbeat` | 保持连接，忽略即可 |
| `ack` | 消息已经保存 |
| `token` | 一条写好的回复，在 `content` 里 |
| `done` | 结束。`messages` 是全部回复 |
| `error` | 这次没有回复成功。带了 `request_id` 的消息会留在队列里，程序自己重试：先马上再试一次，仍不行就隔 30 秒，之后每次加倍，最长隔 15 分钟。收到新消息，或者有一条排队的消息回复成功后，重新从头计 |

### 其他

| 接口 | 做什么 |
|---|---|
| `GET /api/state` | 名字、时区、模型、能收哪些附件、最近 40 条消息、还没回复的消息。加上 `?request_ids=编号,编号` 时，还返回这些消息的状态 |
| `POST /api/attachments` | 上传一个附件。内容就是文件本身，`Content-Type` 写 `image/jpeg`、`image/png`、`image/webp` 或 `audio/wav`。图片不超过 3 MB；音频是 PCM 编码的 WAV，不超过 8 MB 和 260 秒。返回 `201` 和编号 `id`。24 小时内没有用在消息里的会被删掉 |
| `GET /api/attachments/编号` | 取回附件原件 |
| `GET /api/history/dates`、`GET /api/history?date=2026-12-27` | 哪些天有聊天；某一天的聊天 |
| `GET /api/album/dates`、`GET /api/album?date=2026-12-27` | 同上，只看图片和语音 |
| `GET /api/memories`、`GET /api/memories/deleted` | 关于使用者的记忆，最多 80 条；删掉的记忆 |
| `POST /api/memories/编号/forget`、`POST /api/memories/编号/restore` | 删掉、恢复一条记忆。刚聊完、记忆还没整理完时返回 `409`，过一会儿再试。什么时候生效，见[隐私说明](PRIVACY.md#怎么删除) |
| `GET /api/debug/self-memory` | 她说过的关于自己的事。对应的网页是 `/self-memory.html` |
| `GET /api/debug/inner-world` | 好感度和关系阶段。对应的网页是 `/inner-world.html` |

### 重新开始关系

`POST /api/relationship/restart`

关系被判为“已结束”以后，她只会回一句“关系已结束”。这个接口让你们从头认识。网页上的“重新开始”用的就是它。

```json
{ "confirm": "delete-memories" }
```

`confirm` 必须原样写上，表示知道会永久删除记忆。删除哪些、保留哪些，见[重新开始会删掉什么](PRIVACY.md#重新开始会删掉什么)。**不能撤销，先[备份](DEPLOY.md#备份和恢复)。**

成功时返回每一类删了多少条：

```json
{
  "deleted": {
    "memories": 12,
    "recent_events": 5,
    "self_memories": 3,
    "diary_entries": 8,
    "emotion_events": 9,
    "open_jobs": 0
  }
}
```

`open_jobs` 是还没做完、不再做的后台任务。没有成功时，返回下面的状态，记忆都还在：

| 状态 | 含义 |
|---|---|
| `400` | `confirm` 不对，或者内容不是合法的 JSON |
| `409` | 关系没有结束，不需要重新开始 |
| `500` | 没删成，可以再试一次。多半是 `data/diary` 里的文件正被别的程序打开 |

### 开一个新窗口

`POST /api/context/rollover`

“窗口”是每次发给模型的那一段聊天，开头写着人格卡、日记和记忆。平时快满了才换新的。想让删掉的记忆或新写的日记马上生效，可以手动换。

| 字段 | 说明 |
|---|---|
| `keep_rows` | 默认 `false`：只带上最近两天的聊天。`true`：聊天全部保留，只重写开头 |
| `reason` | 可选，写进运行记录的原因编号，只能用字母、数字、`_`、`-` |

它会先让模型分析旧窗口，可能要等一两分钟。分析失败时返回 `500`，窗口不变。

在程序所在的文件夹里运行（各系统相同）：

```
node -e "const fs=require('node:fs'),f='secrets/access-token',h={'Content-Type':'application/json',...(fs.existsSync(f)?{Authorization:'Bearer '+fs.readFileSync(f,'utf8').trim()}:{})}; fetch('http://127.0.0.1:3000/api/context/rollover',{method:'POST',headers:h,body:'{}'}).then(async r=>console.log(r.status,await r.text()))"
```

返回 `200` 和 `{ "generation": 2, "start_id": 37 }`：这是第几个窗口，从哪条消息开始。

### 补写日记

`POST /api/diary/backfill`

给有聊天、没有日记的日子补写，从旧到新，每天一次模型请求。今天不算。

| 字段 | 说明 |
|---|---|
| `from`、`to` | 可选，起止日期，例如 `2026-12-01` |
| `dry_run` | `true` 时只列出要补哪些天，不写。建议先这样看一眼 |

```json
{ "written": ["2026-12-01", "2026-12-02"], "failed": null }
```

某一天失败就停下来，`failed` 里写着日期和原因，后面的日子不会继续，再请求一次即可接着补。日记没有打开时返回 `409`。

## 错误

| 状态 | 含义 |
|---|---|
| `400` | 内容有错，或者不是合法的 JSON |
| `401` | 访问口令不对 |
| `403` | 没有设口令时，来源或域名不被接受 |
| `404` | 没有这个地址或记录 |
| `409` | 现在不能做，或者编号已经用在别的消息上 |
| `413` | 附件太大或太长 |
| `415` | `Content-Type` 不对 |
| `500` | 程序出错，原因在日志里 |
| `502` | 模型服务没有给出能用的回复 |
| `503` | 还没有完成设置；或者 `/api/health` 发现模型服务不正常 |

`/v1/` 开头的接口，错误按 OpenAI 的写法返回：`{ "error": { "message": "说明", "type": …, "param": …, "code": … } }`。其他接口返回 `{ "error": "说明" }`。

还没有完成设置时例外：两种接口都返回 `503` 和 `{ "error": "setup_required", "message": "还没有完成设置" }`。
