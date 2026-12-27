# 代码是怎么组织的

给想改代码的人和 Agent 看。先读“一条消息怎么走”，再按模块表找文件。

- Node.js 24 以上，只用自带的模块，没有 npm 依赖，也没有构建步骤。
- 一个进程，两个端口：网页和 API。数据在一个 SQLite 数据库（`data/openice.db`）和几个 JSON 文件里。
- 入口是 `src/server.mjs`。各部分在 `src/app.mjs` 的 `createApp()` 里装配，每个模块是一个 `createXxx({ 依赖 })` 函数，依赖都从参数传入，测试时可以换掉时钟、随机数和模型服务。

## 启动

```
server.mjs → setup/runtime.mjs ─┬─ 没设置过，或启动失败 → setup/service.mjs（设置页）
                                └─ 设置完成           → app.mjs（聊天）
```

两种状态用同一个网页端口，切换时不用重启。`runtime.mjs` 每 2 秒看一次 `data/settings.json`，命令行改了设置，它就换用新的。程序起不来时退回设置页，并写明原因。

## 一条消息怎么走

1. **接收**：`chat-routes.mjs` 检查内容和编号。`message-queue.mjs` 先把消息存进数据库再处理，所以中途崩溃不会丢。正在写别的回复时，消息排队，最多 12 条合并成一次回复。
2. **看附件**：`perception.mjs`。写回复的服务看不了图时，让另一个服务先写一段描述。
3. **准备窗口**：`context-window.mjs` 取出当前窗口的全部聊天。窗口放不下时换新的，见下文。
4. **找旧事**：`past-reference.mjs` 用规则判断使用者是不是提到了以前的事，而窗口里没有。是的话，`past-recall.mjs` 从记忆、旧聊天和近期的事里查找，附在请求里。
5. **写回复**：`conversation.mjs` 经 `inference-port.mjs` 调用模型，拿到一段草稿。
6. **检查**：
   - 查过旧事的，请模型逐条核对草稿里关于过去的说法有没有依据。没有依据就换成一句“拿不准”。
   - `reply-text.mjs` 去掉动作描写、Markdown 符号和时间。
   - `reply-guards.mjs`、`near-repeat.mjs` 用规则拦下这几种草稿：和之前的回复重复或近似；自称 AI 或模型；声称已经给使用者做了饭、买了东西；把使用者的经历说成自己的。
   - 没有通过就重写，最多两次。还不行，就从 `prompts/fallback-pool.json` 里选一句短话（`fallback.mjs`）。
7. **保存**：使用者的消息、回复、她说的关于自己的事（`self-memory.mjs`）和运行记录，在同一个事务里写入，然后才发给网页。
8. **后台整理**：`background.mjs` 在没人说话时逐条提取记忆（`extraction.mjs`）。任务存在数据库里，重启后接着做；失败会重试，共 5 次。

模型的调用一次只有一个回复在写（`turn-queue.mjs`），后台任务给回复让路。

## 窗口

每次请求发送的内容，是“开头 + 从某条消息起的全部聊天”。开头由 `prelude.mjs` 写成，在一个窗口里保持不变，这样服务商可以重用缓存。顺序是：

1. 人格卡（`prompts/persona.md`，名字由 `persona.mjs` 填入）
2. 上一个窗口的提要，只在因为放满而换窗口时才有
3. 日记
4. 关于使用者的记忆
5. 她说过的关于自己的事

窗口用到 85% 时在后台换新的，用满时当场换：先由 `emotion-batch.mjs` 分析旧窗口，得到心情、关系和提要；再带上最近两天的聊天（不超过 5 万 token，也不超过窗口的一半），重写开头。当场换时，分析失败也照常换，只是没有提要。

因此，新的记忆和日记要到下一个窗口才写进开头；在那之前，模型看到的是聊天原文。

发给模型的旧回复是整理过的副本：`history-view.mjs` 去掉开头的语气词，把破折号换成逗号，免得模型反复模仿自己。数据库里的原文不变。

## 按时间运行的

| 什么 | 什么时候 | 文件 |
|---|---|---|
| 主动说话 | 每 4 到 10 分钟看一次该不该说。由规则决定：时段、上次聊天的时间、好感度、有没有说过要忙或要睡，加一点随机。决定要说才调用模型 | `proactive.mjs`（规则）、`proactive-writer.mjs`（写和存） |
| 日记 | 说晚安 10 分钟后，或者早上 5 点以后补写前一天的（前一天至少有 6 条消息） | `diary.mjs`、`diary-writer.mjs` |
| 情绪分析 | 每天一次，以及换窗口时 | `emotion.mjs`、`emotion-batch.mjs` |

情绪和关系只能由分析改变，使用者说“把好感度设为 100”没有用。它们不会告诉写回复的模型，只影响主动说话的频率。有一个例外：关系一旦被判为“已结束”，她就只会回一句“关系已结束”。

之后的分析不能把它改回来，只有使用者能“重新开始”（`POST /api/relationship/restart`）。它清空记忆、日记、情绪和窗口，中途出错就全部保持原样，见 `restart.mjs`。聊天原文留在 `messages` 里给人看，但不再发给模型：`fresh_start` 记下当时最后一条消息的编号，视图 `current_messages` 只含它之后的消息。

**冷落机制**（`settings.json` 的 `neglect`，默认 `false`）决定使用者不来聊天、不回主动消息，会不会让心情和关系变差。它在第一次设置时定下，第一次启动时写进数据库的 `locked_choices`，之后以那里为准。没有得到回应时少发主动消息，是另一条规则，不受它影响。

## 模块

| 文件 | 负责什么 |
|---|---|
| `server.mjs`、`app.mjs` | 入口；装配、启动、停止 |
| `routes.mjs`、`chat-routes.mjs`、`http-util.mjs` | 两个端口的接口；聊天接口；公用的小函数 |
| `request-guard.mjs` | 谁可以访问：口令、域名、外站来源 |
| `settings.mjs` | 读写 `settings.json`，一次替换多个文件，中断后恢复 |
| `setup/` | `service.mjs` 设置页的接口，`apply.mjs` 检查并写入，`service-config.mjs` 生成 `inference.json`，`probe.mjs` 测试连接 |
| `conversation.mjs`、`message-queue.mjs`、`turn-queue.mjs` | 一轮对话；排队；一次只做一件 |
| `context-window.mjs`、`prelude.mjs`、`token-budget.mjs`、`history-view.mjs` | 窗口；开头；估算长度；旧回复的整理 |
| `past-reference.mjs`、`past-recall.mjs` | 判断是否提到旧事；查找和核对 |
| `reply-text.mjs`、`reply-guards.mjs`、`near-repeat.mjs`、`fallback.mjs` | 清理文字；规则检查；近似重复；备用短句 |
| `extraction.mjs`、`memory-extraction.mjs`、`memories.mjs`、`events.mjs`、`short-memory.mjs` | 提取记忆；提示词和检查；长期记忆；近期的事；重复三天以上的事记为习惯 |
| `self-memory.mjs`、`emotion*.mjs`、`diary*.mjs`、`proactive*.mjs` | 她自己的事；情绪；日记；主动说话 |
| `attachments.mjs`、`perception.mjs` | 附件的检查和保存；描述 |
| `inference-port.mjs` | 调用模型的唯一出口：选服务、换服务、隐去密钥 |
| `inference-config.mjs`、`inference-trust.mjs`、`inference-http.mjs` | 检查 `inference.json`；同意发送的记录；一次请求 |
| `gemini-client.mjs`、`openai-client.mjs`、`model-profiles/` | 两种接口格式；调用参数 |
| `database.mjs`、`migrate.mjs`、`migrations/` | 打开数据库；升级结构 |
| `messages.mjs`、`turn-context.mjs`、`turn-ledger.mjs` | 聊天的读写；这一轮做了什么；运行记录，只有编号和数字，没有原文 |
| `local-time.mjs` | 按使用者的时区算日期 |

`public/` 是网页，不用框架：`app.js` 是聊天页，`setup.js` 是设置页，`page.js` 是各页共用的部分。`scripts/` 是命令行的设置、备份和恢复。

## 数据库

结构在 `src/migrations/001-initial.mjs`。主要的表：

| 表 | 内容 |
|---|---|
| `messages` | 聊天原文。其他内容都可以由它推出来，它是唯一的依据 |
| `current_messages`（视图） | `messages` 里“重新开始”之后的部分；没有重新开始过，就是全部。**发给模型的内容都从这里读** |
| `fresh_start` | 重新开始时最后一条消息的编号，默认 0 |
| `web_message_queue` | 收到了、还没回复的消息 |
| `context_window` | 当前窗口：从哪条开始、开头的文字 |
| `memories`、`short_events` | 关于使用者的长期记忆、近期的事 |
| `self_facts` | 她说过的关于自己的事 |
| `diary` | 日记。`data/diary/` 里的 Markdown 文件是给人看的副本 |
| `attachments` | 附件的信息，文件在 `data/attachments/` |
| `emotional_state`、`relation_tombstone`、`proactive_state` | 心情和关系、关系结束的标记、主动说话的状态 |
| `locked_choices` | 选定后不能改的设置，现在只有冷落机制 |
| `turn`、`turn_event`、`projection_run` | 运行记录、记忆提取任务 |

`*_source` 这些表记录每条记忆来自哪条消息或哪个附件。

## 改代码时要守住的

- **发送前要有同意。** 聊天只能发到 `data/inference-trust.json` 里记着的地址，启动时检查。不要绕过 `inference-port.mjs` 直接请求模型。
- **密钥和聊天不进日志、错误信息和运行记录。**
- **要发给模型的聊天，从 `current_messages` 读，不要直接读 `messages`。** 否则“重新开始”以前的聊天会漏出去。
- **发布过的迁移不能改。** 改数据库结构要新加一个文件，并登记到 `database.mjs`。
- **人格卡的改动会影响每个人的 AI。** 源码仓库的 `tests/golden/` 里存着一段固定对话发给模型的全部请求的校验值，改了提示词，那里的测试会失败。确认是有意的，再按源码仓库里的 `tests/README.md` 更新。
- **窗口的开头在一个窗口里不能变**，不要往里面放时间之类每次都不同的内容。
- 不加 npm 依赖。

## 常见的改动

| 想做什么 | 从哪里开始 |
|---|---|
| 改性格、说话方式 | `src/prompts/persona.md` |
| 改日记、描述图片的提示词 | `src/prompts/` |
| 接入新的模型接口 | [多模态接入指南](MULTIMODAL.md#第三条路写一个新适配器) |
| 调整主动说话的频率 | `src/proactive.mjs` 里的 `CHANCE` 和 `advanceProactive` |
| 加一个接口 | `src/routes.mjs`，同时更新 `public/openapi.json` 和 [API.md](API.md) |
| 加一项设置 | `src/settings.mjs`、`src/setup/apply.mjs`、`public/setup.*`、`scripts/setup.mjs` |

测试在源码仓库的 `tests/` 里，用 `npm test` 运行；发行包里没有。
