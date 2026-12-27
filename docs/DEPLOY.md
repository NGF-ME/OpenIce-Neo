# 部署说明

两种装法，选一种：

- **直接运行**：装一个 Node.js 就行。不熟悉 Docker 的人选这个。
- **用 Docker**：程序装在一个隔离的“容器”里。已经在用 Docker 的人选这个。

不想自己动手的话，把仓库地址发给你的 Agent，让它“按 AGENTS.md 部署”。

目录：[直接运行](#直接运行) · [用 Docker](#用-docker) · [手机和其他电脑访问](#手机和其他电脑访问) · [开机自动启动](#开机自动启动) · [升级](#升级) · [备份和恢复](#备份和恢复) · [卸载](#卸载) · [常见问题](#常见问题)

## 直接运行

### 1. 打开终端

终端是输入命令的窗口。

- **Windows**：在开始菜单搜索 “PowerShell”，打开它。
- **macOS**：按 `Command + 空格`，输入 “终端” 或 “Terminal”。
- **Linux**：打开系统里的“终端”。

下面的命令，都是复制一行，粘贴到终端，按回车。

### 2. 安装 Node.js

Node.js 是运行这个程序的环境，需要 24 或更新的版本。先看看装了没有：

```
node --version
```

显示 `v24` 或更大的数字，就跳到下一步。提示找不到命令，或者数字太小：

- **Windows、macOS**：到 https://nodejs.org/zh-cn/download 下载标着 LTS（长期支持版）的安装程序，一路点“下一步”。装完**关掉终端再重新打开**。
- **Linux**：系统自带的版本常常太旧。运行下面几行，从 nodejs.org 下载 Node.js 24，核对以后装到 `/usr/local`。适用于常见的 64 位电脑（x64 和 arm64），也可以在上面那个网页上选别的装法：

  ```bash
  u=https://nodejs.org/dist/latest-v24.x
  a=$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')
  f=$(curl -fsS $u/SHASUMS256.txt | grep -o "node-v[0-9.]*-linux-$a\.tar\.gz")
  curl -fLO $u/$f && curl -fsS $u/SHASUMS256.txt | grep -F "$f" | sha256sum -c - && sudo tar -xzf $f -C /usr/local --strip-components=1 --no-same-owner
  ```

装完再运行一次 `node --version`，能显示版本号才算装好。Linux 上提示 `libatomic.so.1: cannot open shared object file` 的话，还要装 `libatomic1`；Debian 和 Ubuntu 运行 `sudo apt-get install -y libatomic1`。

### 3. 下载程序

到[发布页](https://github.com/NGF-ME/OpenIce-Neo/releases)，在最上面的版本里下载 `openice-neo-版本号.zip`，解压。标着 Pre-release（预发布）的也可以用。**不要下载 “Source code”**，那是 GitHub 自动生成的。

建议解压到自己的用户文件夹下，例如 `C:\Users\你的名字\`。不要放在会自动同步的网盘文件夹里，那样聊天和密钥也会被传上去。

想确认文件没有损坏或被换过：把同一处的 `SHA256SUMS.txt` 也下载下来，算出 zip 的校验值，和文件里写的比较，要完全一样（不分大小写）。

```powershell
Get-FileHash openice-neo-0.1.0-preview.zip      # Windows
```

```bash
shasum -a 256 openice-neo-0.1.0-preview.zip     # macOS；Linux 用 sha256sum
```

然后让终端进入解压出来的文件夹，里面能看到 `src` 的那一层。`cd` 后面是文件夹的位置，也可以输入 `cd` 和一个空格以后，把文件夹拖进终端：

```
cd openice-neo-0.1.0-preview
```

**想改代码的人**可以改用 Git 取源码：`git clone https://github.com/NGF-ME/OpenIce-Neo.git`，再 `cd OpenIce-Neo`。后面的步骤一样。

### 4. 启动

```
node src/server.mjs
```

终端里会出现这样一段：

```
请在浏览器里打开这个链接完成设置：

  http://127.0.0.1:3000/setup.html#code=XXXX-XXXX-XXXX-XXXX
```

`code=` 后面是一次性的设置码，用来确认是你本人在设置。把**整个链接**复制到浏览器里打开。

### 5. 在网页上完成设置

页面会一步步带你走：

1. **欢迎**。
2. **模型服务**。推荐 Gemini：打开 https://aistudio.google.com/apikey ，登录 Google 账号，创建一个密钥，复制过来。填好后点“测试连接”。用别的服务，就选“自己的 API”，要填三样：API 地址、模型名、上下文长度（模型一次最多能读多少内容，看服务商或模型的说明）。模型在自己电脑上的话，地址类似 `http://127.0.0.1:11434/v1`（Ollama 的默认地址），密钥空着。
3. **名字**。她叫什么由你决定，没有默认值，以后可以改。
4. **头像**。可以不选，用自带的图形。
5. **时间和访问口令**。选时区；访问口令可以留空，但建议设一个，点“随机生成”就行。留空时页面会写明风险，见[隐私说明](PRIVACY.md#访问口令和-https)。
6. **确认**。页面会写明聊天内容将发到哪个地址，同意后才能开始。

**有一项以后不能改**：“时间和访问口令”那一步里的“冷落机制”，默认关着。打开的话，长时间不来聊天可能会让她的心情和你们的关系变差。它只能在第一次设置时选，拿不准就保持关闭，见[冷落机制](CONFIGURATION.md#冷落机制)。

完成后自动进入聊天，不用重启。以后打开 http://127.0.0.1:3000 就行。

### 6. 停止和再次启动

- 停止：在终端里按 `Ctrl + C`，或者直接关掉终端窗口。电脑睡眠时它也会暂停。
- 再次启动：打开终端，用 `cd` 进入文件夹，运行 `node src/server.mjs`。

**改过端口或监听地址的话，每次启动都要带上同样的设置**，否则会退回默认值：端口 3000，只有这台电脑能打开。不想每次都写，见[保存端口和监听地址](#保存端口和监听地址)。

### 在后台运行时

Agent 替你部署的，或者自己用后台方式启动的，没有可以关的窗口。用进程编号来停止：

```powershell
Stop-Process -Id 编号      # Windows
```

```bash
kill 编号                  # Linux
```

macOS 上由系统在后台运行，停止和再启动见[开机自动启动](#macos)。

**不知道编号**，就按端口找。换过端口的话，把 3000 换成你的。

Windows，第二行显示这个程序是怎么启动的：

```powershell
$id = (Get-NetTCPConnection -LocalPort 3000 -State Listen).OwningProcess | Select-Object -Unique; $id
(Get-CimInstance Win32_Process -Filter "ProcessId=$id").CommandLine
```

macOS / Linux，把第二、三行的“编号”换成第一行显示的 PID：

```bash
lsof -nP -iTCP:3000 -sTCP:LISTEN
ps -p 编号 -o args=
lsof -a -p 编号 -d cwd
```

Linux 上没有 `lsof` 的话，用 `ss -ltnp 'sport = :3000'` 和 `readlink /proc/编号/cwd`。

**先确认是 OpenIce-Neo，再停。** 要同时符合：启动命令里有 `server.mjs`；在浏览器里打开 http://127.0.0.1:3000 ，看到的是你的聊天页或设置页；macOS 和 Linux 上，显示的文件夹是程序所在的文件夹。不符合就是别的程序，不要停它。

再次启动，还想放在后台，就在程序所在的文件夹里运行：

```powershell
# Windows
(Start-Process node -ArgumentList 'src/server.mjs' -WindowStyle Hidden -RedirectStandardOutput server.log -RedirectStandardError server-error.log -PassThru).Id
```

```bash
# Linux
setsid nohup node src/server.mjs > server.log 2>&1 &
sleep 3; pgrep -xf 'node src/server.mjs'
```

显示的数字就是新的编号。Linux 上不要省掉 `setsid`，否则关掉终端后程序也会停。macOS 没有 `setsid`，请用[开机自动启动](#macos)的办法。

程序的提示和出错原因写在 `server.log` 里，Windows 上出错原因在 `server-error.log` 里。

### 保存端口和监听地址

需要哪个写哪个。只有要给手机和其他电脑用时，才写 `OPENICE_HOST`。

Windows，运行一次就一直有效。**写完要重新打开 PowerShell**：

```powershell
[Environment]::SetEnvironmentVariable('OPENICE_PORT', '3100', 'User')
[Environment]::SetEnvironmentVariable('OPENICE_API_PORT', '3101', 'User')
[Environment]::SetEnvironmentVariable('OPENICE_HOST', '0.0.0.0', 'User')
```

想取消，就把值换成 `$null` 再运行一次。

macOS / Linux，写在启动命令前面，记下整行，以后照着用。Linux 上放在后台时，写在 `setsid` 前面；macOS 上由系统在后台运行时，改[那一节](#macos)里的文件：

```bash
OPENICE_PORT=3100 OPENICE_API_PORT=3101 OPENICE_HOST=0.0.0.0 node src/server.mjs
```

用 Docker 时写在 `.env` 里，一直有效。

## 用 Docker

需要 Docker 和 compose v2。Windows 和 macOS 安装 [Docker Desktop](https://www.docker.com/products/docker-desktop/)，Linux 按 [Docker 的说明](https://docs.docker.com/engine/install/)安装。

先[下载并解压程序](#3-下载程序)，让终端进入那个文件夹，再运行：

```
docker compose up -d --build
docker compose logs openice
```

最后一条命令显示日志，里面有带设置码的链接，在浏览器里打开它。如果还没有出现，等几秒再运行一次。之后的步骤和上面的第 5 步一样。

默认只有这台电脑能访问。访问口令同样可以留空，但建议设一个。容器里的程序分不清访问来自哪里，所以留空时，总是按“其他设备也能访问”来提示风险。

常用命令：

| 做什么 | 命令 |
|---|---|
| 看日志 | `docker compose logs openice` |
| 停止 | `docker compose stop` |
| 再次启动 | `docker compose start` |
| 查看访问口令 | `docker compose exec openice cat secrets/access-token` |
| 重新打开设置页 | `docker compose exec openice node scripts/setup.mjs --reopen` |

聊天和密钥分别放在 `data` 和 `secrets` 两个卷（Docker 管理的存储空间）里，删掉并重建容器不会丢。

**换端口**：在同一个文件夹里新建一个名为 `.env` 的文本文件，写上要改的行，再运行一次 `docker compose up -d`：

```
OPENICE_PORT=3100
OPENICE_API_PORT=3101
```

**模型跑在这台电脑上**：容器里的 `localhost` 指容器自己。API 地址要写成 `http://host.docker.internal:端口/v1`，并勾选“在我自己的局域网里”。

## 手机和其他电脑访问

默认只有这台电脑能打开。要让同一个局域网（同一个 Wi-Fi）里的设备也能用：

**先设一个访问口令。** 不设也能用，但那样同一网络里的任何人都能看你们的聊天、冒充你说话。还没有设过的话，运行 `node scripts/setup.mjs --reopen`，在“时间和访问口令”那一步填上，见[怎样重新打开设置页](CONFIGURATION.md)。

**1. 用新的监听地址启动。** `0.0.0.0` 的意思是“接受来自任何设备的连接”。

Windows：

```powershell
$env:OPENICE_HOST = '0.0.0.0'
node src/server.mjs
```

macOS / Linux：

```bash
OPENICE_HOST=0.0.0.0 node src/server.mjs
```

这样启动只对这一次有效，下次要写同样的内容，见[保存端口和监听地址](#保存端口和监听地址)。

Docker：在 `.env` 文件里加一行 `OPENICE_BIND=0.0.0.0`，再运行 `docker compose up -d`。

**2. 允许通过防火墙。** Windows 第一次会弹出窗口，只勾选“专用网络”，然后允许。

**3. 查这台电脑的局域网地址。** 通常以 `192.168.` 或 `10.` 开头。

- Windows：`ipconfig`，看“IPv4 地址”。
- macOS：`ipconfig getifaddr en0`
- Linux：`hostname -I`。在 WSL 里不能用这个地址，见下文。

**4. 在手机浏览器里打开** `http://那个地址:3000`，输入访问口令。

### 程序装在 WSL 里

WSL 是 Windows 里的 Linux。**想给手机和其他电脑用，建议直接在 Windows 上运行**，不要装在 WSL 里：

- 默认情况下，`hostname -I` 显示的是 WSL 内部的地址，其他设备打不开。要用管理员身份在 Windows 上加端口转发和防火墙规则，再用 Windows 的局域网地址打开。
- WSL 空闲时会自己关掉，程序也跟着停。

### 在外面用，或者用域名打开

不要在路由器上把这个端口开放到互联网，因为连接没有加密。可以用这两种办法：

- **VPN**，例如 Tailscale、WireGuard。连上以后，用这台电脑在 VPN 里的地址打开，不用改别的。
- **带 HTTPS 的反向代理**：一个放在前面的程序，负责加密，再把访问转给 OpenIce-Neo。Cloudflare Zero Trust 这类服务也属于这一种。代理要把浏览器用的域名原样传过来。以 nginx 为例，要加一行 `proxy_set_header Host $http_host;`。

设了访问口令，域名可以直接用。没有设口令时，程序不接受陌生的域名，要先登记。新建 `setup.json`：

```json
{ "allowed_hosts": ["chat.example.com"] }
```

```
node scripts/setup.mjs --config setup.json
```

也可以运行 `node scripts/setup.mjs --reopen`，再用那个域名打开设置页，走完以后会自动登记。

只有代理自己会要求登录时，才建议不设口令。

## 开机自动启动

先手动启动一次，确认能正常聊天，再做这一步。用 Docker 的不需要做：容器会自己恢复，只要让 Docker 开机启动。

### Windows

在程序所在的文件夹里打开 PowerShell，运行下面几行。它会在“启动”文件夹里放一个快捷方式，登录后自动运行，窗口最小化在任务栏里：

```powershell
$startup = [Environment]::GetFolderPath('Startup')
$link = (New-Object -ComObject WScript.Shell).CreateShortcut("$startup\OpenIce-Neo.lnk")
$link.TargetPath = (Get-Command node).Source
$link.Arguments = 'src\server.mjs'
$link.WorkingDirectory = "$PWD"
$link.WindowStyle = 7
$link.Save()
```

如果改过监听地址或端口，要先[保存下来](#保存端口和监听地址)，快捷方式才会用到。

取消自启：按 `Win + R`，输入 `shell:startup`，删掉 OpenIce-Neo 快捷方式。

### macOS

在程序所在的文件夹里打开终端，运行：

```bash
mkdir -p ~/Library/LaunchAgents
cat > ~/Library/LaunchAgents/openice-neo.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>openice-neo</string>
  <key>WorkingDirectory</key><string>$PWD</string>
  <key>ProgramArguments</key>
  <array><string>$(command -v node)</string><string>src/server.mjs</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>OPENICE_HOST</key><string>127.0.0.1</string></dict>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$PWD/server.log</string>
  <key>StandardErrorPath</key><string>$PWD/server.log</string>
</dict>
</plist>
EOF
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/openice-neo.plist
```

改过监听地址，就改 `OPENICE_HOST` 后面的值；改过端口，就在同一个 `<dict>` 里加上 `<key>OPENICE_PORT</key><string>3100</string>`，`OPENICE_API_PORT` 同样。

程序不要放在“桌面”“文稿”或“下载”里，macOS 会阻止后台程序读取这些文件夹。

停止和再启动：

```bash
launchctl bootout gui/$(id -u)/openice-neo
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/openice-neo.plist
```

取消自启：先停止，再运行 `rm ~/Library/LaunchAgents/openice-neo.plist`。

### Linux

在程序所在的文件夹里运行。适用于使用 systemd 的系统，多数发行版都是：

```bash
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/openice-neo.service <<EOF
[Unit]
Description=OpenIce-Neo

[Service]
WorkingDirectory=$PWD
ExecStart="$(command -v node)" src/server.mjs
Environment=OPENICE_HOST=127.0.0.1
Restart=on-failure

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now openice-neo
loginctl enable-linger
```

改过监听地址，就改 `Environment=` 那一行；改过端口，就加一行 `Environment=OPENICE_PORT=3100`，`OPENICE_API_PORT` 同样。

最后一行让它在你没有登录时也运行。看日志：`journalctl --user -u openice-neo`。取消自启：`systemctl --user disable --now openice-neo`。

## 升级

先[备份](#备份和恢复)，再按你的装法选一种。

### 直接运行

1. 停止程序。
2. 下载新版的发行包，解压到**新的文件夹**，不要盖在旧文件夹上。先不要启动。
3. 把旧文件夹里的 `data` 和 `secrets` 两个文件夹整个移到新文件夹里。`backups` 想留着也移过去。
4. 在新文件夹里启动，看看以前的聊天在不在。
5. 设过开机自动启动的，在新文件夹里[重新设一次](#开机自动启动)，否则启动的还是旧文件夹。macOS 和 Linux 上，先运行那一节里取消自启的命令。
6. 都正常以后，再删掉旧文件夹。

要是已经启动过新版，新文件夹里会多出空的 `data` 和 `secrets`：先停止程序，把新文件夹里的这两个改个名字，再移。

### Docker

聊天和密钥在 Docker 的卷里，不在文件夹里，所以不用搬：

1. 下载新版的发行包，解压到新的文件夹。
2. 旧文件夹里有 `.env` 的话，复制到新文件夹里。
3. 在新文件夹里运行 `docker compose up -d --build`。它会换掉旧的容器，接着用原来的卷。

文件夹叫什么名字都没有关系：卷的名字由 `compose.yaml` 里的 `name: openice-neo` 决定，不要改这一行，也不要用 `-p` 或 `COMPOSE_PROJECT_NAME` 换名字，否则打开的会是一份空的，看起来像聊天丢了。改回原来的名字，聊天就回来了。

### 用 Git 取的源码

停止程序，运行 `git pull`，再启动。用 Docker 的，运行 `git pull` 和 `docker compose up -d --build`。

### 退回旧版

升级后数据库可能更新成新的结构，旧版本不一定能再打开它。要退回旧版，请同时恢复升级前的备份。

## 备份和恢复

备份包含 `data` 里的全部内容：聊天、记忆、日记、图片和设置。**备份没有加密**，请放在只有你能看到的地方。

密钥和口令不在备份里。恢复到另一台电脑后，重新填一次就行。冷落机制的选择在备份里，恢复后沿用，不能重选。

### 备份

不用停止程序。程序正占着终端的话，另开一个终端窗口，用 `cd` 进入程序所在的文件夹，运行：

```
node scripts/backup.mjs
```

备份放在 `backups` 文件夹里，以备份时的时间命名。想放到别处，就在后面写一个还不存在的文件夹：`node scripts/backup.mjs D:\我的备份\openice-1`。这台电脑坏了，`backups` 也会一起丢，所以最好再复制一份到别的地方。

Docker：

```
docker compose exec openice node scripts/backup.mjs backups/latest
docker compose cp openice:/app/backups/latest ./openice-backup
docker compose exec openice rm -r backups/latest
```

### 恢复

1. 停止程序。
2. 把现在的 `data` 文件夹改个名字留着，例如 `data-old`。恢复不会覆盖已有的数据。
3. 运行下面的命令，最后是那份备份的位置：

   ```
   node scripts/restore.mjs backups/2026-12-27-093000
   ```

4. 启动程序。没有密钥时会回到设置页，按提示重新填。

Docker 的恢复会**先删掉现在的聊天**。还需要的话，先按上面的办法备份：

```
docker compose down
docker volume rm openice-neo_data
docker compose run --rm --no-deps --user root --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER -v ./openice-backup:/backup:ro openice sh -c "node scripts/restore.mjs /backup && chown -R node:node data"
docker compose up -d
```

## 卸载

1. 想留着聊天的话，先备份，并把备份移到别的地方。
2. 取消开机自启，停止程序。
3. 删掉整个文件夹。用 Docker 的先运行 `docker compose down --volumes --rmi local`，**这会删掉全部聊天和密钥，不能恢复**。
4. 到 [Google AI Studio](https://aistudio.google.com/apikey) 或你的服务商那里，删掉这个密钥。

## 常见问题

**提示端口已经被占用**

别的程序在用 3000 或 3001，也可能是 OpenIce-Neo 已经在另一个窗口里运行。先检查有没有开了两个。确实是别的程序，就换两个端口：

```powershell
# Windows
$env:OPENICE_PORT = '3100'; $env:OPENICE_API_PORT = '3101'; node src/server.mjs
```

```bash
# macOS / Linux
OPENICE_PORT=3100 OPENICE_API_PORT=3101 node src/server.mjs
```

之后网址里的 3000 也换成 3100。以后每次启动都要带上这两个设置，否则又会用回 3000，见[保存端口和监听地址](#保存端口和监听地址)。

**设置码找不到了，或者显示不对**

停止程序再启动，会打印一个新的链接，旧的作废。用 Docker 时运行 `docker compose restart`，再看日志。连续输错几次要等一会儿才能再试。

**提示密钥不对**

回到服务商的页面重新复制，注意不要漏掉头尾，也不要带空格。还不行就新建一个密钥。

**提示额度不够，或者聊着聊着不回复了**

免费额度按每分钟和每天计算。等几分钟再试；还不行就等到第二天，或者在 Google 那边启用计费。没有得到回复的消息会留着，程序自己会重试。查看用量和余额，要到服务商的页面；想少用一些，见[控制用量](CONFIGURATION.md#控制用量)。

**页面要访问口令，但是忘了**

口令就在 `secrets/access-token` 文件里，用记事本打开看。Docker 见上面的命令表。

**想改密钥、名字或者别的设置**

另开一个终端窗口，用 `cd` 进入程序所在的文件夹，运行 `node scripts/setup.mjs --reopen`。链接**不在这个窗口里**，而在正运行着程序的那个窗口里，几秒内出现；在后台运行时，在 `server.log` 里。程序没在运行，就先启动它。聊天不会丢，不想改的项目可以留空。见[配置说明](CONFIGURATION.md)。

**启动后又回到设置页**

页面上方和终端里会写原因。常见的是：`secrets` 文件夹没有一起搬过来，所以找不到密钥或口令；或者手动改过的文件写错了。

**提示“没有设访问口令时，不能用域名打开”**

设一个访问口令，或者登记这个域名，见[在外面用，或者用域名打开](#在外面用或者用域名打开)。

**她只回“关系已结束”**

每天的情绪分析把你们的关系判成了“已结束”。聊天页会出现“重新开始”，确认两次后可以重新认识，但她会忘掉以前的一切。动手前先[备份](#备份和恢复)。如果有关系结束之前的备份，也可以恢复它，但那之后的聊天会没有。见[重新开始会删掉什么](PRIVACY.md#重新开始会删掉什么)。

**双击 `server.mjs` 没有反应，或者打开了编辑器**

它不能双击运行，请按上面的步骤在终端里启动。
