# 给 Agent 的说明

照这一个文件就能替用户部署 OpenIce-Neo。它是单用户的中文聊天服务：Node.js 24 以上，没有 npm 依赖，不需要 `npm install`。

命令都在程序所在的文件夹（有 `src` 和 `package.json` 的那一层）里运行。标了“两种系统相同”的命令，在 PowerShell 和 bash 里写法一样。

## 不能做的事

1. **不替用户同意。** 配置里的 `consent.send_chat_to` 表示“同意把聊天发给这个地址”。必须先问用户，得到明确同意再写。
2. **不打印密钥和访问口令。** 不写进聊天、命令行参数、日志或 `setup.json`，也不用 `cat`、`Get-Content` 把它们显示出来。
3. **不把 `data/`、`secrets/`、`setup.json`、`.env` 提交到 Git。** `.gitignore` 已经挡住，不要用 `git add -f`。
4. **不替用户决定“不设访问口令”。** 不设也能完成设置，但能连到这个地址的人就能看聊天、冒充用户说话。必须先问；用户没有明确选择不设，就设一个。
5. **不读用户的聊天。** 不打开 `data/openice.db`，排查问题也不需要它。`/api/state` 的返回里有聊天，只取下文指定的字段。
6. **不删 `data/`。** 那里是全部聊天和记忆，删了找不回来。
7. **不替用户决定冷落机制。** 它只能在第一次设置时选，以后不能改。部署前必须问；用户没有明确回答，就保持 `false`。
8. **不替用户“重新开始”关系。** `POST /api/relationship/restart` 会永久删除记忆和日记，只能由用户自己在网页上确认。

## 第 1 步：先问用户

一次问完：

| 问题 | 说明 |
|---|---|
| AI 叫什么名字 | 1 到 20 个字，没有默认值，不要替用户起 |
| 用哪个模型服务 | 推荐 Gemini；或者任何 OpenAI 兼容接口，要有地址、模型名和上下文长度 |
| 同意把聊天发出去吗 | 说清地址和内容：“聊天、记忆、日记、上传的图片和语音会发送到 `https://generativelanguage.googleapis.com`。”直接运行、模型也在这台电脑上时不用问。走容器时仍要问，可以说明：“内容只发到这台电脑上的模型，不会发到外面。” |
| 知道免费密钥的条件吗 | 仅 Gemini：“用免费额度时，Google 会用这些内容改进产品，可能有人工审阅；启用计费的项目不会。欧洲经济区、瑞士和英国适用付费服务的数据规定。”条款：https://aistudio.google.com/docs/terms |
| 时区 | IANA 名称，例如 `Asia/Shanghai`。可以取系统时区，但要跟用户确认 |
| 只在本机用，还是手机和其他电脑也要用 | 决定监听地址 |
| 要访问口令吗 | 建议设。只有前面已经有别的保护时才建议不设，例如 VPN、Cloudflare Zero Trust、带登录的反向代理。说清后果：“不设的话，能连到这个地址的人都能看聊天、冒充你说话、查看记忆。” |
| 会用域名打开吗 | 只在用户选择不设口令时问。域名要写进 `allowed_hosts`，否则会被拒绝 |
| 要打开冷落机制吗 | **必须问，并说明以后不能改。** 可以这样说：“打开以后，长时间不来聊天、不回她主动发的消息，可能会让她的心情和你们的关系变差。关着就不会。默认关着。这一项只能现在选，设置完成后不能再改。” |

不用问，但要告诉用户：联网搜索默认关着，是付费的测试功能；人格卡里把使用者称作“他”，现在不能改。

### 用户要自己在网页上完成设置

用户选择自己填的话，只做这几步，上表的其他问题都不用问，网页会问：

1. 只问两件事：只在本机用，还是其他设备也要用；端口用默认的 3000 和 3001 行不行。
2. 做第 2 步。跳过第 3 步，不写 `setup.json`。
3. 按第 4 步设好监听地址和端口，不运行 `setup.mjs`，直接在后台启动。容器运行 `docker compose up -d --build --wait` 就行。
4. 等几秒，从 `server.log`（容器：`docker compose logs openice`）里取出带设置码的完整链接，形如 `http://…/setup.html#code=…`，交给用户。在其他设备上打开时，把 `localhost` 换成这台机器的地址。
5. `GET /api/setup/status` 返回 `"state":"setup"`，就是在正常等待设置。第 5 步的检查这时还做不了。
6. **不替用户填写或提交。** 重启程序会换新的设置码，旧链接作废，要重新取。
7. 用户填完后，`GET /api/state` 不带口令返回 `401`（没设口令时是 `200`），就是设置好了。再做第 6 步。

## 第 2 步：检查环境

两条路选一条。有 Node.js 24 以上就直接运行；没有 Node.js 但有 Docker，就用容器。都没有时，请用户安装其中一个（https://nodejs.org/zh-cn/download ），不要擅自安装。那个网页上的 Linux 命令要在浏览器里才看得到；可以直接运行的命令在 `docs/DEPLOY.md` 的“2. 安装 Node.js”里，用户同意后再运行。

```
node --version              # v24 或更高
docker compose version      # 走容器时需要，v2 或更高
```

- 装完一定要运行 `node --version`，能显示版本号才算装好。提示 `libatomic.so.1: cannot open shared object file` 时，再装 `libatomic1`（Debian、Ubuntu：`sudo apt-get install -y libatomic1`）。
- 用 nvm 装的 Node，在非交互的 shell 里会找不到 `node`。先运行 `. ~/.nvm/nvm.sh`，或者用 `node` 的绝对路径。

### 下载程序

**优先用发行包**，不用构建。到[发布页](https://github.com/NGF-ME/OpenIce-Neo/releases)取最新的发行版，标着 Pre-release（预发布）的也算。下载名字以 `openice-neo-` 开头的附件，**不要下载 GitHub 自动生成的 “Source code”**。

查最新的版本号。显示的是标签，去掉前面的 `v` 就是版本号：

```powershell
# PowerShell
(Invoke-RestMethod https://api.github.com/repos/NGF-ME/OpenIce-Neo/releases)[0].tag_name
```

```bash
# Linux / macOS
curl -fsS https://api.github.com/repos/NGF-ME/OpenIce-Neo/releases | grep -m1 '"tag_name"'
```

先进入要安装的位置，例如用户文件夹，不要放在会同步的网盘里。下面的命令下载、核对、解压，再进入解压出来的文件夹。版本号换成刚查到的：

```powershell
# PowerShell
$v = '0.1.0-preview'
$u = "https://github.com/NGF-ME/OpenIce-Neo/releases/download/v$v"; $f = "openice-neo-$v.zip"
Invoke-WebRequest -UseBasicParsing "$u/$f" -OutFile $f
Invoke-WebRequest -UseBasicParsing "$u/SHA256SUMS.txt" -OutFile SHA256SUMS.txt
$want = (@(Get-Content SHA256SUMS.txt) -match [regex]::Escape($f) -split '\s+')[0]
if ($want -and (Get-FileHash $f).Hash -eq $want) { Expand-Archive $f -DestinationPath .; Set-Location "openice-neo-$v" } else { Write-Error '核对没有通过' }
```

```bash
# Linux / macOS
v=0.1.0-preview
u=https://github.com/NGF-ME/OpenIce-Neo/releases/download/v$v; f=openice-neo-$v.tar.gz
curl -fLO "$u/$f" && curl -fLO "$u/SHA256SUMS.txt"
check() { if command -v sha256sum >/dev/null; then sha256sum -c -; else shasum -a 256 -c -; fi; }
grep -F "$f" SHA256SUMS.txt | check && tar xzf "$f" && cd "openice-neo-$v" || echo '核对没有通过' >&2
```

**核对没有通过，就停下来告诉用户**，不要解压，也不要运行。

只有用户要改代码，或者发行包确实下载不了时，才用 `git clone https://github.com/NGF-ME/OpenIce-Neo.git`，并告诉用户用的是源码。核对没有通过不算“下载不了”。

默认用 3000（网页）和 3001（API）两个端口。被占用时换两个空的，见第 4 步。

## 第 3 步：准备密钥、口令和配置

### 密钥

**请用户自己在程序所在的文件夹运行下面的命令**，粘贴密钥后回车。不要让用户把密钥发到聊天里。模型服务不需要密钥时跳过。

Windows（PowerShell）：

```powershell
New-Item -ItemType Directory -Force secrets | Out-Null
[IO.File]::WriteAllText("$PWD\secrets\api-key", [Net.NetworkCredential]::new('', (Read-Host '粘贴密钥' -AsSecureString)).Password)
```

粘贴时屏幕上只显示 `*`。`Ctrl + V` 不起作用时，用鼠标右键粘贴。

Linux / macOS：

```bash
mkdir -p secrets && chmod 700 secrets
read -rs KEY && (umask 077; printf %s "$KEY" > secrets/api-key); unset KEY
```

粘贴时屏幕上什么都不显示，这是正常的。

用户还没有给密钥时，停下来等。**不要自己去找**：不翻环境变量、别的项目或配置文件。

用户说密钥已经在某个环境变量里时，先问能不能用这个变量。同意了，配置里才改用 `"api_key_env": "变量名"`，不需要上面的文件；以后每次启动时，这个变量都要在。

### 访问口令

用户要设口令时，用这条命令生成一个随机的，不显示内容（两种系统相同）：

```
node -e "const fs=require('node:fs'); fs.mkdirSync('secrets',{recursive:true}); fs.writeFileSync('secrets/access-token', require('node:crypto').randomBytes(18).toString('base64url'), {mode:0o600})"
```

走容器时先跳过，第 4 步会在容器里生成。

用户明确选择不设时，不要运行它，并把下面配置里的 `access_token_file` 那一行换成 `"access_token": null`。

### 配置文件

在程序所在的文件夹建 `setup.json`（UTF-8）。相对路径从这个文件所在的目录算起。想从示例改起，就先把 `examples/setup.example.json` 复制到程序所在的文件夹，改名为 `setup.json` 再改；直接用 `examples/` 里的原文件会找不到密钥。

用 Gemini：

```json
{
  "service": {
    "type": "gemini",
    "model": "gemini-flash-latest",
    "api_key_file": "secrets/api-key"
  },
  "persona_name": "用户起的名字",
  "timezone": "Asia/Shanghai",
  "neglect": false,
  "consent": { "send_chat_to": "https://generativelanguage.googleapis.com" },
  "access_token_file": "secrets/access-token"
}
```

用别的服务时，换掉 `service` 和 `consent`。服务不需要密钥时，删掉 `api_key_file` 那一行：

```json
{
  "service": {
    "type": "custom",
    "base_url": "https://api.example.com/v1",
    "model": "服务商给的模型名",
    "context_tokens": 32768,
    "api_key_file": "secrets/api-key"
  },
  "consent": { "send_chat_to": "https://api.example.com" }
}
```

全部字段：

| 字段 | 必填 | 说明 |
|---|---|---|
| `service.type` | 是 | `gemini` 或 `custom` |
| `service.model` | `custom` 必填 | Gemini 默认 `gemini-flash-latest` |
| `service.api_key_file` / `service.api_key_env` | Gemini 必填 | 密钥文件，或环境变量的名字。只写一个。不能直接写密钥 |
| `service.base_url` | `custom` 必填 | API 地址，大多以 `/v1` 结尾。外网地址必须是 `https://` |
| `service.context_tokens` | 否 | 仅 `custom`。模型实际的上下文长度，默认 32768，最少 12288 |
| `service.lan` | 否 | 仅 `custom`。地址是局域网里的另一台机器时写 `true`，这样可以用 `http://` |
| `service.structured`、`service.reasoning_reserve_tokens` | 否 | 仅 `custom`。不用写，`--test` 会自动选 |
| `persona_name` | 是 | 名字 |
| `timezone` | 是 | IANA 时区名称 |
| `consent.send_chat_to` | 模型不在本机时必填 | 用户同意的地址，只写到域名和端口，要和模型服务的地址一致 |
| `access_token_file` / `access_token_env` | 否 | 口令所在的文件，或环境变量的名字。口令是 8 到 128 位英文字母、数字、符号。用户选择不设时，改写成 `"access_token": null`。**第一次设置时必须明确写其中一种，漏写等于不设口令**；以后不写，表示沿用原来的 |
| `allowed_hosts` | 否 | 没有口令时，还可以用哪些域名打开，例如 `["chat.example.com"]`。`localhost`、IP 地址、不带点的主机名和 `.local` 不用写。设了口令就不检查域名 |
| `web_search` | 否 | 默认 `false`。用户主动要求时才写 `true`，仅 Gemini |
| `diary` | 否 | 默认 `true`，每天写一篇日记 |
| `neglect` | 否 | 冷落机制，默认 `false`。用户明确要求打开时才写 `true`。**只能在第一次设置时写，以后不能改**，手动改文件也不生效 |
| `avatar_file` | 否 | PNG、JPG、WebP，不超过 2 MB。不写就用自带的图形 |

已经设置过以后，只写要改的字段就行，其余和密钥都沿用。`neglect` 不用再写；写成和原来不同的值，退出码是 2，`fields` 里有 `neglect`，**其他设置也一项都不会写入**。去掉这一项再运行。

## 第 4 步：写入设置并启动

### 路径一：直接运行

先设好监听地址和端口。都用默认值（只在本机、3000 和 3001）时跳过这一段。**只运行需要的那一块，不要整段复制。**

仅当用户要在手机或其他电脑上打开。这会让局域网里的设备都能连上：

```powershell
# PowerShell
$env:OPENICE_HOST = '0.0.0.0'
```

```bash
# Linux / macOS
export OPENICE_HOST=0.0.0.0
```

仅当 3000 或 3001 被占用：

```powershell
# PowerShell
$env:OPENICE_PORT = '3100'; $env:OPENICE_API_PORT = '3101'
```

```bash
# Linux / macOS
export OPENICE_PORT=3100 OPENICE_API_PORT=3101
```

这些只对当前终端有效。**后面的命令要在同一个终端里运行。** 具体来说：

- `OPENICE_HOST`：写入设置和启动时要一致，否则风险提示不准。
- `OPENICE_PORT`、`OPENICE_API_PORT`：只在启动时起作用。
- `OPENICE_DATA_DIR`、`OPENICE_SECRETS_DIR`（一般不用设）：设置、启动、备份和恢复都必须一致，否则读写的是另一个文件夹。

写入设置（两种系统相同）。`--test` 会先发几条不含聊天内容的短请求，通过了才写入，可能要一两分钟：

```
node scripts/setup.mjs --config setup.json --test
```

成功时退出码为 0，输出里有 `"ok": true` 和 `"tested": true`。`warnings` 不为空时，把里面的话告诉用户。然后在后台启动：

```powershell
# PowerShell
$p = Start-Process node -ArgumentList 'src/server.mjs' -WindowStyle Hidden -RedirectStandardOutput server.log -RedirectStandardError server-error.log -PassThru
$p.Id    # 记下来，停止时用 Stop-Process -Id
```

```bash
# Linux
setsid nohup node src/server.mjs > server.log 2>&1 &
sleep 3; pgrep -xf 'node src/server.mjs'  # 进程编号，记下来，停止时用 kill
```

Linux 上不能省掉 `setsid`：只用 `nohup` 的话，终端会话一关，程序就停了，日志里也没有痕迹。`$!` 不一定是程序的编号，不要用它。显示了不止一个编号，或者用绝对路径启动时，改用 `ss -ltnp 'sport = :3000'` 按端口查。

macOS 没有 `setsid`。照 `docs/DEPLOY.md` 的“开机自动启动”里 macOS 那一节做，由系统在后台运行；监听地址和端口写在那个文件里。

**关掉启动它的会话，另开一个会话，再确认程序还在。**

用 `Start-Process` 或 `setsid` 启动的程序不会随电脑重启。需要开机自启时，见 `docs/DEPLOY.md` 的“开机自动启动”。

### 路径二：容器

对外默认只映射到 `127.0.0.1`，只有这台电脑能打开。

需要改时，先在程序所在的文件夹建 `.env`，只写需要的行。仅当其他设备也要访问：

```
OPENICE_BIND=0.0.0.0
```

仅当 3000 或 3001 被占用：

```
OPENICE_PORT=3100
OPENICE_API_PORT=3101
```

启动，等到健康为止（两种系统相同）：

```
docker compose up -d --build --wait
```

把密钥送进容器的卷里，再删掉外面这份：

```powershell
# PowerShell
Get-Content -Raw secrets\api-key | docker compose exec -T openice sh -c 'umask 077; cat > secrets/api-key'
Remove-Item secrets\api-key
```

```bash
# Linux / macOS
docker compose exec -T openice sh -c 'umask 077; cat > secrets/api-key' < secrets/api-key
rm secrets/api-key
```

生成口令，送入配置，写入设置（两种系统相同）。用户选择不设口令时，跳过第一条：

```
docker compose exec -T openice node -e "const fs=require('node:fs'); fs.writeFileSync('secrets/access-token', require('node:crypto').randomBytes(18).toString('base64url'), {mode:0o600})"
docker compose cp setup.json openice:/app/setup.json
docker compose exec -T openice node scripts/setup.mjs --config setup.json --test
```

写入后几秒内会自动进入聊天，不用重启容器。

模型跑在用户这台电脑上时，容器里不能用 `localhost`。地址写 `http://host.docker.internal:端口/v1`，加上 `"lan": true` 和 `"consent": { "send_chat_to": "http://host.docker.internal:端口" }`。在容器看来这是另一台机器，所以要有同意，先问用户。

## 第 5 步：确认成功

等 5 秒，在本机运行（端口换成实际的）。它依次打印下表三项的结果，都符合才算成功。

直接运行时，两种系统相同：

```
node -e "const fs=require('node:fs'),f='secrets/access-token',h=fs.existsSync(f)?{Authorization:'Bearer '+fs.readFileSync(f,'utf8').trim()}:{},b='http://127.0.0.1:3000'; (async()=>{ console.log((await fetch(b+'/api/state')).status); const s=await (await fetch(b+'/api/state',{headers:h})).json(); console.log(s.persona_name,s.timezone,s.model,s.authRequired); console.log((await (await fetch(b+'/api/health',{headers:h})).json()).ok) })()"
```

容器在前面加 `docker compose exec -T openice`，其余一样。

| 检查 | 请求 | 预期 |
|---|---|---|
| 口令生效 | `GET /api/state`，不带口令 | `401`；用户选择不设口令时是 `200` |
| 设置生效 | `GET /api/state`，带 `Authorization: Bearer 口令` | `200`，`persona_name`、`timezone`、`model` 与配置一致，`authRequired` 为 `true`（不设口令时为 `false`） |
| 模型服务可用 | `GET /api/health`，带口令 | `200`，`"ok": true` |

- 第一项是 `503`：还在设置状态。运行过 `setup.mjs` 的，看日志里“没有启动成功”后面的原因；等用户自己在网页上设置的，这是正常的。
- 设置完成之前，API 端口（3001）不监听，连不上是正常的。
- 有的服务不提供模型列表，`/api/health` 会是 `503`。此时以 `--test` 的结果为准。
- 不要为了测试而发聊天消息，它会留在用户的聊天和记忆里。

## 第 6 步：交给用户

告诉用户：

1. 网址：`http://127.0.0.1:3000`。其他设备用 `http://这台电脑的局域网地址:3000`。
2. 访问口令在 `secrets/access-token` 文件里，请他们自己打开看。容器里用 `docker compose exec openice cat secrets/access-token`。第一次打开网页时要填。没有设口令时，把 `warnings` 里 `no_access_password` 那句话转告他们。
3. 聊天存在 `data/`（容器：名为 `data` 的卷），聊天内容会发往哪个地址，怎么备份（`docs/DEPLOY.md`）。
4. 冷落机制选的是开还是关，以后不能改。
5. **怎么停止、怎么再启动。** 把完整的命令写给用户，进程编号、文件夹、端口都换成实际的：
   - Windows：停止是 `Stop-Process -Id 进程编号`；再启动，先 `cd` 到程序所在的文件夹，再运行第 4 步的 `Start-Process` 那一行。
   - Linux：停止是 `kill 进程编号`；再启动，先 `cd` 到程序所在的文件夹，再运行第 4 步的 `setsid` 那一行。
   - macOS：停止是 `launchctl bootout gui/$(id -u)/openice-neo`；再启动是 `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/openice-neo.plist`。
   - 容器：`docker compose stop` 和 `docker compose start`，在程序所在的文件夹里运行。
   - 每次启动，编号都会变。忘了编号，见 `docs/DEPLOY.md` 的“在后台运行时”。
6. 直接运行、又改过监听地址或端口时：每次启动前都要重新设同样的环境变量，否则会退回默认值。把那几行一起写进启动命令，或者照 `docs/DEPLOY.md` 的“保存端口和监听地址”做。容器的 `.env` 一直有效。

最后删掉 `setup.json`。它不含密钥，但已经没用了。

## 退出码

`scripts/setup.mjs` 总是在标准输出打印 JSON（`--help` 除外）。失败时原来的设置不变。

| 退出码 | 含义 | 怎么办 |
|---|---|---|
| 0 | 成功 | 看 `warnings` 和 `web_search`，见下文 |
| 1 | 其他错误 | 看 `message`。多半是 `data/` 或 `secrets/` 不能写，或 `secrets/` 放进了 `data/` 里 |
| 2 | 配置有错 | `fields` 指出哪一项、错在哪里，改好再运行 |
| 3 | 连接测试没通过 | 看 `test.parts[].code`，见下表。只运行 `--test` 时，联网搜索被拒绝也是 3，原因在 `test.web_search.reason` |
| 4 | 缺少同意 | `address` 是要同意的地址。去问用户，不要自己填 |

成功时还要看两项：

- `warnings`：列表，每项是 `{ "code", "message" }`。`no_access_password` 表示没有设访问口令，`model_service` 表示模型能用但有不足。把 `message` 告诉用户。
- `web_search`：写了 `true` 却返回 `"enabled": false`，说明被服务拒绝，已自动关掉。把 `reason` 告诉用户。

连接测试的结果：

| `code` | 怎么办 |
|---|---|
| `key_missing`、`key_invalid` | 请用户重新运行保存密钥的命令 |
| `forbidden`、`region` | 密钥没有权限，或地区不支持。请用户换密钥或服务 |
| `quota` | 额度用完或太频繁。等几分钟；仍然不行就请用户查看额度 |
| `model_not_found` | 核对模型名 |
| `not_found`、`bad_response`、`redirect` | 地址不对，多半少了 `/v1` |
| `unreachable`、`timeout`、`tls` | 检查地址、网络、证书；本机模型先确认已经启动 |
| `server_error` | 服务商出错，过几分钟再试 |
| `bad_request`、`empty_reply` | 换一个支持对话的模型 |
| `thinking_only`、`inline_thinking` | 在模型服务里关掉或调低思考，或打开“分离思考内容” |
| `internal` | 再试一次，仍然不行就看终端输出 |

`node src/server.mjs` 正常停止时退出码为 0。端口被占用或环境变量不对时为 1，原因在标准错误里。

## 以后要做的事

| 事情 | 做法 |
|---|---|
| 改某项设置 | `setup.json` 里只写要改的字段，运行 `node scripts/setup.mjs --config setup.json --test`。服务正在运行时，几秒内自动生效 |
| 加上或换掉访问口令 | 分两步。① 生成新口令：第 3 步“访问口令”的命令，容器用第 4 步的那条。② 配置写 `{ "access_token_file": "secrets/access-token" }`，运行 `node scripts/setup.mjs --config setup.json`。**写入设置后，旧口令才失效**，每台设备要重新输入 |
| 测试现在的设置 | `node scripts/setup.mjs --test`，不改任何东西 |
| 让用户自己在网页上改 | `node scripts/setup.mjs --reopen`，带设置码的链接出现在服务的日志里 |
| 用户觉得用量太大 | `docs/CONFIGURATION.md` 的“控制用量” |
| 用程序收发消息 | `docs/API.md` |
| 接入别的看图或语音服务 | `docs/MULTIMODAL.md` |
| 升级、备份、卸载 | `docs/DEPLOY.md` |

## 改代码时

- 先看 `docs/ARCHITECTURE.md`。
- 用 `git clone` 取源码仓库，不要在发行包里改。
- `npm test` 运行全部测试，只在源码仓库里有。测试只连本机的假服务，不需要密钥。
- 不加 npm 依赖。
- 测试里只用编造的对话和假密钥。
