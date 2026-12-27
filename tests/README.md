# 测试

```
npm test                                  # 全部
node --test tests/chat.test.mjs           # 只跑一个文件
```

需要 Node 24 以上，不需要安装任何依赖。测试不连外网，也不需要密钥：

- 模型服务由 `support/fixture.mjs` 里的假服务代替，回答写在测试里。
- 每个测试用自己的临时数据目录，结束后删除。不会碰 `data/` 和 `secrets/`。
- 时间由测试控制，不看电脑的钟。
- 只监听本机的 21000–21999 端口。

对话都是编的，不要放进真实聊天。

## 每个文件测什么

| 文件 | 内容 |
| --- | --- |
| `chat` `message-queue` | 收发消息、不重复回答、排队、断线后补发和重试的间隔、OpenAI 客户端 |
| `reply-checks` | 回复发出前的清理和检查、备用回复、核对旧事 |
| `window` `small-window` | 给模型看的那段聊天：怎样增长、怎样换新，以及上下文很短时怎样取舍 |
| `memory` `diary` `proactive` | 记忆、日记、主动消息 |
| `neglect` | 冷落机制开和关的差别，选定后不能更改 |
| `restart` | 关系结束后重新开始：删掉什么，旧内容不再发给模型，失败时恢复原样 |
| `attachments` | 图片和语音 |
| `persona` `time-zone` | 名字和人格卡、时区和夏令时 |
| `inference` | 模型服务的配置、同意记录、密钥、联网搜索、出错时的处理 |
| `http-api` `request-guard` `start-stop` | 接口、谁能访问、启动和停止 |
| `backup` | 备份和恢复 |
| `golden` | 一段固定对话发给模型的全部请求，逐字节核对 |
| `setup-*` `ui-*` | 设置和网页 |

## golden 失败时

说明发给模型的内容变了。如果不是有意的，去找原因。如果是有意的，更新后检查差异，一起提交：

```
OPENICE_UPDATE_GOLDEN=1 node --test tests/golden.test.mjs
```

（PowerShell：先执行 `$env:OPENICE_UPDATE_GOLDEN = '1'`，跑完用 `Remove-Item Env:OPENICE_UPDATE_GOLDEN` 去掉。）
