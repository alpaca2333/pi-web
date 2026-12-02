# pi-web

浏览器里的 [pi](https://github.com/earendil-works/pi) 客户端。Node 服务器把浏览器与 `pi --mode rpc` 子进程桥接起来，前端是一个不依赖构建工具的静态页面。

零运行时依赖：后端只用 Node 内置模块（`http`、`child_process`），前端是原生 HTML/CSS/ES Module。`jsdom` 仅用于测试。

另外带一个独立的**门户 / 管理器**（`manager.js` + `web-manager/`）：它不是模型，也不参与对话，只负责按配置启停多个 pi-web 实例、设置每个实例的工作目录和监听地址 / 端口，并在 pi-web 崩溃时把它拉回来；门户页签统一管理这些实例，并登记外部网站入口。管理器与 pi-web 是两个进程，pi-web 挂掉不影响控制台。

## 架构

```
浏览器 (index.html + app.js)
   │  POST /api/command        → 命令（prompt / abort / set_model / switch_session …）
   │  GET  /api/events (SSE)   ← 流式事件（文本增量、工具调用、思考、状态）
   │  DELETE /api/sessions     → 删除会话文件（侧边栏 ✕）
   ▼
Node server (server.js + lib/)
   │  JSONL over stdin/stdout
   ▼
pi --mode rpc  ← 每个浏览器标签页一个进程，使用 pi 自己的模型与凭据配置
```

- 会话、模型、思考等级、工具全部由 pi 负责，Web 端不保存任何密钥。
- 打开的标签页以 client id 对应一个 pi 进程。client id 存在 `localStorage`（同浏览器关掉页面再打开会接回同一个进程）；同一浏览器开多个标签页时，新标签页会通过 `BroadcastChannel` 确认 id 是否已被占用，被占用就换新 id，各标签页仍是独立进程。
- 会话文件仍写在 pi 默认目录 `~/.pi/agent/sessions/`，终端里的 `pi -c` 可以继续同一个会话。

### 服务端模块

`server.js` 只做进程装配：建 HTTP server、监听端口、启动预热、定时回收空闲进程、处理 SIGINT/SIGTERM。业务按职责放在 `lib/`：

```
server.js              入口与装配（启动 / 回收定时器 / 优雅关闭）
  └─ lib/routes.js     HTTP 路由表与请求处理（/api/events、/api/command、/api/sessions、/api/settings/keys …）
       ├─ lib/bridges.js   浏览器 client → pi 进程注册表、预热池、空闲回收、改 key 后重启
       │    └─ lib/bridge.js        单个 pi 子进程：RPC 帧、命令响应、SSE 订阅、运行态快照、扩展对话框
       │         ├─ lib/assistant-event.js  增量事件 → 半截 assistant 消息
       │         └─ lib/protocol.js         允许的 RPC 命令、图片命令、对话框上限
       ├─ lib/sessions.js  会话 JSONL 列表 / 摘要缓存 / 删除（只依赖 bridges 的进程状态）
       ├─ lib/credentials.js  pi auth.json 读写、provider key 状态与打码
       ├─ lib/images.js     图片附件校验与规范化
       ├─ lib/http.js        JSON / body / 静态文件 / client id 校验
       └─ lib/config.js     CLI 参数与环境变量、路径、限额、pi 子进程环境
            └─ lib/log.js   带时间戳的日志
```

依赖方向自上而下单向：`routes → bridges/sessions/credentials/images/http → bridge → config/log`；`bridge` 不反向依赖路由或注册表（预热进程退出通过回调通知注册表），因此没有循环 import。改某项行为时只需要看对应模块。

### 控制层（门户 / 管理器）

```
浏览器 (web-manager/index.html + app.js)
   │  页签「应用」：GET /api/apps → 外部应用卡片（pi-web 实例在另一页签）
   │  页签「pi-web 实例」：实例管理表单、日志、启停
   │  GET  /api/instances          → 实例列表 / 状态
   │  GET  /api/apps               → 手工登记的外部网站
   │  POST /api/instances          → 新建实例（cwd / host / port）
   │  POST /api/instances/:id/…    → start / stop / restart / logs
   │  GET  /i/<id>/…               → 实例反向代理
   │  GET  /a/<id>/…               → 外部应用反向代理（可选）
   ▼
manager.js（独立进程，不含模型）
   │  spawn node server.js --cwd … --host … --port …
   ▼
一个或多个 pi-web server.js 实例（各自的工作目录与监听地址）
```

管理器只按磁盘上的 `instances.json` 做确定性动作：拉起、停止、每 3 秒 `GET /api/info` 体检、进程意外退出时按固定退避重拉。它的 pid 与运行时信息分开存放（`instances.json` 存配置，`runtime/*.json` 存 pid），所以管理器自己被重启后能接管仍在运行的实例，不会重复拉起或误杀。门户里手工登记的外部应用存在 `apps.json`，只作为入口链接，不参与监管。

## 环境要求

- Node.js >= 20（开发时使用 v26），npm 随 Node 一起安装
- curl（可选，`./piweb.sh status` 用它读管理器状态）

**pi CLI 和插件不用自己装**：`./piweb.sh install` 会一次搞定（见下面的「初始化」）。

## 初始化

刚 clone 下来跑一次这个就够了，重复跑是幂等的（已装的全部跳过）：

```bash
cd pi-web
./piweb.sh install          # 或 npm run setup
```

它做四件事：

1. 检查 Node >= 20，`npm install` 装测试用的 `jsdom`；
2. 没有 `pi` 就 `npm i -g @earendil-works/pi-coding-agent`（已装则报版本号）；
3. 按 `tools/plugins.txt` 补齐插件（默认 `npm:pi-agent-goal`、`npm:@bytetrue/pi-web-search`），`pi list` 里已有的跳过；
4. 检查模型凭据，缺了就提示怎么配。

只要插件不想装，把 `tools/plugins.txt` 里对应行删掉/注释掉再跑一次；临时跳过某一堆用 `./piweb.sh install --no-plugins`（另有 `--no-pi`、`--dry-run`）。

`./piweb.sh start` / `run` 启动前也会自动检查一遍，发现缺 `pi` 或插件就先把初始化补上（`PI_WEB_NO_BOOTSTRAP=1` 可以关掉这个行为）。也可以直接用 `node server.js` 跑，此时依赖、pi、插件都需要自己准备好。

### 配置模型凭据

pi 自己的配置（`~/.pi/agent/auth.json` 与 `~/.pi/agent/models-store.json`）始终有效。除此之外，pi-web 设置面板里还能直接填 **DeepSeek API Key**（侧边栏左下角齿轮 → 「DeepSeek API Key」），三种方式任选：

1. **设置面板里填（推荐）**：打开设置 → 填入 key → 保存。写进 **pi 自己的凭据文件 `~/.pi/agent/auth.json`**（`{"type":"api_key","key":"…"}`，权限 0600，其它 provider 的凭据原样保留），所以终端里的 `pi` 和 Web 端用的是同一把 key。浏览器只会拿到打码后的回显（`sk-a…mnop`），key 明文不会回传给页面。
   - 为什么写 auth.json 而不是塞环境变量：pi 的凭据解析是「auth.json 里有这条凭据就只用它，`DEEPSEEK_API_KEY` 只在没有存过凭据时才看」。如果你以前在终端 `pi auth login` 过，环境变量就被忽略了，设置面板会显得没生效。
   - 保存后，如果你当前这个标签页还是空对话（没在跑、也没开过会话），服务端会直接把这个标签页的 pi 进程换成读新凭据的；正在生成的对话、已经开过会话的标签页不受影响（新标签页立即可用）。
   - 点「清除」会从 `auth.json` 删掉 deepseek 这条（终端里的 pi 也不再使用它）；如果只有环境变量，状态会标注「来自环境变量」。
   - pi 的配置目录不是默认值时（`PI_CODING_AGENT_DIR`，或 `--pi-args "--agent-dir …"`），pi-web 会跟着写到同一个 `auth.json`。
2. 先在终端跑一次 `pi` 完成登录/选择模型，之后启动 pi-web 即可；
3. 或通过环境变量提供密钥再启动 server（只在这条凭据没存进 auth.json 时生效），例如：

```bash
DEEPSEEK_API_KEY=... node server.js
# 其他示例：ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY / OPENROUTER_API_KEY
```

服务端接受的 provider（`POST /api/settings/keys` 的 `provider` 字段）：`deepseek`、`anthropic`、`openai`、`gemini`、`openrouter`，分别对应同名环境变量；设置面板目前只暴露 DeepSeek。

默认模型取自 pi 的 settings；也可以用 `--pi-args "--provider deepseek --model deepseek-flash"` 固定模型。

## 快速开始

```bash
cd pi-web
./piweb.sh install            # 首次：装 npm 依赖 + pi CLI + 插件
./piweb.sh start              # 默认启动管理器：0.0.0.0:80
```

浏览器打开 `http://<这台机器的 IP>/`，默认登录：

```
用户名：alpaca
密码：Yakamoz123
```

登录后新建 pi-web 实例（工作目录 + 其它端口）。
管理器默认监听 `0.0.0.0:80`；80 需要 root 或 `CAP_NET_BIND_SERVICE`。
**默认密码写在脚本里，能访问 80 的人都可能尝试它，部署到网络前请改成自己的密码**（见下面「登录」）。

仍然可以直接启动单个 pi-web（旧行为，不经过管理器）：

```bash
./piweb.sh instance start --port 4399 --cwd ~/Projects/my-app
# 或
node server.js --port 4400 --cwd ~/Projects/my-app
node server.js --pi-args "--provider deepseek --model deepseek-flash"
```

### 配置项

| CLI | 环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `--port` | `PI_WEB_PORT` | `4399` | 监听端口 |
| `--host` | `PI_WEB_HOST` | `127.0.0.1` | 监听地址（无鉴权，别随手改成 `0.0.0.0`） |
| `--cwd` | `PI_WEB_CWD` | 当前目录 | pi 的工作目录，决定工具作用范围和会话列表 |
| `--pi` | `PI_BIN` | `pi` | pi 可执行文件路径 |
| `--pi-args` | `PI_WEB_PI_ARGS` | 空 | 追加给每个 pi 进程的参数，如 `--provider x --model y` |
| — | `PI_WEB_SESSION_DIR` | `~/.pi/agent/sessions` | 会话文件根目录；设置后会同步以 `PI_CODING_AGENT_SESSION_DIR` 传给每个 pi 进程，避免服务端和 pi 写到不同目录 |
| — | `PI_WEB_IDLE_MS` | `1800000` | 标签页关闭后 pi 进程的空闲回收时间 |
| — | `PI_WEB_PREWARM` | `1` | 服务端预先启动一个 pi 进程供浏览器接管（省掉约 2 秒冷启动）；内存紧张时设成 `0` |
| — | `PI_WEB_MAX_IMAGE_MB` | `8` | 单张图片上限（`prompt`/`steer`/`follow_up` 的 `images`） |
| — | `PI_WEB_MAX_IMAGES` | `8` | 单条消息最多附带的图片数 |
| — | `PI_WEB_MAX_IMAGES_TOTAL_MB` | `24` | 单条消息图片总大小上限 |
| — | `PI_WEB_MAX_BODY_MB` | `40` | `/api/command` 请求体上限（base64 会膨胀，需大于图片上限） |
| — | `PI_WEB_PI_PKG` | `@earendil-works/pi-coding-agent` | 初始化时 `npm i -g` 安装的 pi 包名（国内镜像/固定版本时改它） |
| — | `PI_WEB_PLUGINS_FILE` | `tools/plugins.txt` | 初始化要装的插件清单 |
| — | `PI_WEB_PLUGIN_SCOPE` | `user` | `local` 时插件写进项目 `.pi/settings.json`（需要 pi 的项目信任 `--approve`） |
| — | `PI_WEB_NO_BOOTSTRAP` | `0` | 设 `1` 后 `start` / `run` 不再自动补装 pi 和插件 |

## 门户与管理器（网页控制台）

当 pi-web 后端自己挂掉时，原来的页面也会跟着不可用。管理器是**另一个进程**，专门守着这些实例。

```bash
./piweb.sh start              # 默认 0.0.0.0:80；manager start 是等价写法
```

默认登录 `alpaca` / `Yakamoz123`。浏览器打开 `http://<主机>/`（本机可以用 `http://127.0.0.1/`）。

控制台分成两个页签：

- **应用**（默认）：手工登记的外部网站入口（名称 / 地址 / 图标 / 标签 / 描述），之后统一从这里进入。pi-web 实例不显示在这个列表里，它们在「pi-web 实例」页签管理，实例卡片上的「打开」可以直接进入 `/i/<id>/`。应用默认只登记地址（适合独立部署、自带域名 / 端口的站点）；勾选「通过门户反向代理访问」后，门户会打开 `/a/<id>/`，由管理器把请求原样转发到填写的上游 `http://…`，应用本身需要配置同样的子路径（例如 Vite 的 `base=/a/<id>/`）。应用清单存在状态目录的 `apps.json`，可以直接编辑或纳入备份。
- **pi-web 实例**：一级只列一行（状态点 + 名称 + 状态 + 主操作「打开 / 启动」），点中哪一行才展开哪一行的详情（工作目录、监听、进程、自动重拉、日志 / 编辑 / 重启 / 删除）；页面、实例与应用的动作统一为「14px 线性图标 + 短文字」按钮（带 Tooltip），未选中的实例保持一行，信息解释都收在 Hover Tooltip 里。

> 信息层级、渐进披露和文案规则的设计决策记录在 [`docs/project/design/manager-portal-ux.md`](docs/project/design/manager-portal-ux.md)，来源是 Dojo UI 设计语言第 3 节「信息架构、简洁性与产品化规范」。

实例页签里可以：

- 新建 / 编辑 / 删除实例，给每个实例单独设置**工作目录**、**监听地址**、**端口**，以及可选的 `--pi-args`（provider / model 等）；工作目录旁边的「选择…」会弹出文件夹浏览器（列的是**管理器所在机器**上的目录），不用手敲路径；
- 启动 / 停止 / 重启实例，查看 pid、uptime、健康状态与最近日志；
- 进程意外退出且打开「自动重拉」时，按 1s → 2s → 4s → 8s → 16s 的固定退避重启；
- 运行中改了工作目录 / 地址 / 端口时，会标出「配置已改，等待重启」，点「重启生效」才应用，避免悄悄打断对话；
- 管理器重启后自动接管仍然活着的旧实例（通过 `runtime/<id>.json` 校验 pid、命令行和 `/api/info` 的 cwd）。

迁移已有的 pi-web：在控制台按它原来的 **cwd + 端口** 建一条记录，然后点「启动」。管理器会先发现端口上已经有一个工作目录对得上的 pi-web，直接接管它（Linux/Termux 需要 `lsof` 找 pid；没有 `lsof` 时会报端口被占用，可先手动停掉旧实例再启动）。

常用命令：

```bash
./piweb.sh start              # 启动管理器（manager start 等价）
./piweb.sh status             # 管理器 + 被管实例状态
./piweb.sh logs               # 跟踪管理器日志
./piweb.sh stop               # 只停管理器，托管的 pi-web 实例继续运行
./piweb.sh run                # 前台运行管理器，方便看报错
./piweb.sh restart            # 停 + 起管理器

./piweb.sh instance start     # 直接启动单个 pi-web（旧行为）
./piweb.sh instance status    # 单实例状态
./piweb.sh instance stop      # 停单实例
```

`stop` 不杀实例是有意为之：控制面退出时，数据面继续跑；下次启动会接管。机器重启后实例不会自己回来，需要用 systemd / Termux:Boot 之类的机制把 `./piweb.sh start` 挂到开机（管理器会按每个实例的 `desired` 状态把它们拉起来）。

### 登录

脚本内置了默认登录：**`alpaca` / `Yakamoz123`**。打开控制台会先看到登录页。
默认密码是公开写在 `piweb.sh` 里的，建议用环境变量覆盖：

```bash
PI_WEB_MANAGER_USERNAME=admin \
PI_WEB_MANAGER_PASSWORD='换成你自己的密码' \
./piweb.sh start
```

也可以绑到局域网 / 公网地址（默认已经是）：

```bash
PI_WEB_MANAGER_USERNAME=admin \
PI_WEB_MANAGER_PASSWORD='换成你自己的密码' \
./piweb.sh start --host 0.0.0.0 --port 80
```

不想在环境变量里放明文时，先生成 scrypt 哈希，再用 `PASSWORD_HASH`：

```bash
# 参数形式（会进 shell history，注意）
node tools/manager-password.mjs '换成你的密码'

# 或从 stdin 读，密码不出现在进程参数里
printf '%s' '换成你的密码' | node tools/manager-password.mjs

PI_WEB_MANAGER_USERNAME=admin \
PI_WEB_MANAGER_PASSWORD_HASH='scrypt$...' \
./piweb.sh manager start --host 0.0.0.0
```

登录使用 `HttpOnly` + `SameSite=Lax` 会话 Cookie，默认 7 天有效；点右上角「退出」立即失效。管理器重启后内存里的会话会清空，需要重新登录。连续 8 次输错密码（10 分钟内）会锁 5 分钟。

脚本默认的 `alpaca` / `Yakamoz123` 只是为了开箱可用，**不是安全凭据**：控制台能启停进程、改工作目录，裸露到网络等于把机器执行入口交出去。请尽快用环境变量或密码哈希覆盖默认密码；没有设置密码时管理器只允许绑 `127.0.0.1`。确实要开放无登录访问时，必须显式设置 `PI_WEB_MANAGER_ALLOW_UNAUTHENTICATED=1`（启动日志会打印警告）。

systemd 示例（`Restart=on-failure` 保证管理器本身也挂了会被拉回来）：

```ini
[Unit]
Description=pi-web manager
After=network-online.target

[Service]
Type=forking
WorkingDirectory=/path/to/pi-web
Environment=PI_WEB_MANAGER_HOST=0.0.0.0
Environment=PI_WEB_MANAGER_PORT=80
# 要在局域网访问时设置登录；只用回环可以删掉这两行
Environment=PI_WEB_MANAGER_USERNAME=admin
Environment=PI_WEB_MANAGER_PASSWORD=change-me
ExecStart=/usr/bin/bash /path/to/pi-web/piweb.sh start
ExecStop=/usr/bin/bash /path/to/pi-web/piweb.sh stop
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

Termux 可以用 `~/.termux/boot/piweb.sh`，内容一行：`bash /path/to/pi-web/piweb.sh start`（记得在环境里带上登录密码）。

### 端口 80 统一入口（反向代理）

管理器可以自己占 `0.0.0.0:80`，pi-web 实例继续用其它端口；管理器会把
`http://<host>/i/<实例 id>/` 反向代理到对应实例，这样对外只需要暴露 80。
如果 80 上已经有一个旧的 pi-web，需要先把它停掉或改到其它端口：

```bash
# 需要 root 或 CAP_NET_BIND_SERVICE 才能绑 80
# piweb.sh start 默认就是 0.0.0.0:80，这里不用再写 --host/--port
sudo env PI_WEB_MANAGER_USERNAME=admin \
  PI_WEB_MANAGER_PASSWORD='换成你的密码' \
  ./piweb.sh start
```

然后在控制台里新建实例，建议把实例的监听地址设为 `127.0.0.1`、端口设成
`4399` / `4400` 等（不要用 80）。控制台的「打开」按钮会指向：

```
http://<主机>/i/<实例 id>/
```

- `/`、`/api/*`：管理器控制台与登录
- `/i/<id>/`：该实例的 pi-web（页面、静态资源、API、SSE 都走这里）
- `/a/<id>/`：门户里开启了反向代理的外部应用（路径原样转发到应用上游）
- 实例原本的直连地址（`http://127.0.0.1:4399`）仍然可用，便于本机调试
- 代理路由同样需要登录；未登录访问 `/i/<id>/` 或 `/a/<id>/` 会先跳回登录页，登录后自动返回
- `/i/<id>`、`/a/<id>` 会自动补成结尾斜杠（子路径下的相对资源 / API 前缀需要结尾斜杠）

如果机器不允许绑 80（例如 Termux），可以显式改成其它端口：

```bash
PI_WEB_MANAGER_HOST=127.0.0.1 PI_WEB_MANAGER_PORT=4500 ./piweb.sh start
```

或者用 Nginx / Caddy 把 80 转发到 `127.0.0.1:4500`，管理器内部的 `/i/<id>/` 仍然可用。

### 管理器配置

| CLI | 环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `--host` | `PI_WEB_MANAGER_HOST` | `0.0.0.0`（`piweb.sh start`） | 控制台监听地址；直接 `node manager.js` 时默认 `127.0.0.1` |
| `--port` | `PI_WEB_MANAGER_PORT` | `80`（`piweb.sh start`） | 控制台监听端口；直接 `node manager.js` 时默认 `4500` |
| `--state-dir` | `PI_WEB_MANAGER_STATE_DIR` | `~/.local/state/pi-web/manager` | 实例清单、runtime、实例日志、门户应用清单 |
| — | `PI_WEB_MANAGER_TITLE` | `pi web 门户` | 门户顶栏 / 浏览器标签页标题 |
| `--piweb-dir` | `PI_WEB_MANAGER_PIWEB_DIR` | 本仓库 | 被管理实例共用的 pi-web 代码目录（包含 `server.js`） |
| `--username` | `PI_WEB_MANAGER_USERNAME` | `alpaca`（`piweb.sh start`） | 登录用户名 |
| `--password` | `PI_WEB_MANAGER_PASSWORD` | `Yakamoz123`（`piweb.sh start`） | 登录密码（明文）；生产环境请覆盖 |
| `--password-hash` | `PI_WEB_MANAGER_PASSWORD_HASH` | 空 | scrypt 密码哈希，优先级高于明文；用 `tools/manager-password.mjs` 生成 |
| — | `PI_WEB_MANAGER_ALLOW_UNAUTHENTICATED` | `0` | `1` = 允许无登录绑非回环地址（危险） |
| — | `PI_WEB_MANAGER_SESSION_HOURS` | `168` | 登录会话有效期（小时） |
| — | `PI_WEB_MANAGER_LOGIN_MAX_FAILURES` | `8` | 一个窗口内允许的失败次数，超过后锁定 |
| — | `PI_WEB_MANAGER_LOGIN_WINDOW_MINUTES` | `10` | 失败计数窗口（分钟） |
| — | `PI_WEB_MANAGER_LOGIN_BLOCK_MINUTES` | `5` | 触发限流后的锁定时长 |
| — | `PI_WEB_MANAGER_HEALTH_MS` | `3000` | 巡检 / 体检间隔 |
| — | `PI_WEB_MANAGER_STOP_MS` | `5000` | SIGTERM 后等待多久再 SIGKILL |
| — | `PI_WEB_MANAGER_LOG_MB` | `5` | 单实例日志轮转阈值 |

每个实例的子进程环境继承管理器环境，管理器会用 `server.js` 的现有参数（`--cwd` / `--host` / `--port` / `--pi-args`）启动实例；会话、模型、凭据仍然完全由 pi 自己管理。

### 管理器 API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/auth/status` | 是否启用登录、当前会话是否已登录（公开） |
| `POST` | `/api/auth/login` | body `{"username","password"}`，成功后下发会话 Cookie（公开） |
| `POST` | `/api/auth/logout` | 退出当前会话（公开） |
| `GET` | `/api/info` | 管理器版本、监听地址、状态目录、实例数、外部应用数 |
| `GET` | `/api/instances` | 全部实例（配置 + runtime） |
| `GET` | `/api/apps` | 门户里手工登记的外部应用 |
| `POST` | `/api/apps` | 添加应用；body：`name` / `url` / `description` / `icon` / `tag` / `newTab` / `proxy`（`proxy: true` 时 `url` 填上游 `http://…`，门户改用 `/a/<id>/`） |
| `PATCH` | `/api/apps/:id` | 修改应用 |
| `DELETE` | `/api/apps/:id` | 从门户移除应用（不影响应用本身） |
| `POST` | `/api/instances` | 新建；body：`name` / `cwd` / `host` / `port` / `piArgs` / `autoRestart` / `start` |
| `PATCH` | `/api/instances/:id` | 修改；可带 `restart: true` 立即重启应用启动参数 |
| `DELETE` | `/api/instances/:id?force=1` | 删除；运行中必须 `force` |
| `POST` | `/api/instances/:id/start\|stop\|restart` | 启停 |
| `GET` | `/api/instances/:id/logs?lines=200` | 日志尾部 |
| `GET` | `/api/fs/dirs?path=/abs/dir` | 列出该目录的子目录，给控制台的文件夹选择器用；空 `path` = 主目录，含 `~` 展开 |
| `POST` | `/api/instances/bulk` | body `{"action":"start"\|"stop"}`，全部启停 |

启用登录后，除上表三个 `/api/auth/*` 之外的接口都要求有效会话 Cookie（浏览器登录后自动携带）。应用地址只接受 `http(s)://` 或以 `/` 开头的站内路径，避免 `javascript:` 之类被点开。静态控制台本身不鉴权，否则连登录框都打不开。**没有设置密码又绑非回环地址时管理器拒绝启动。** 另外 pi-web 实例本身仍然没有鉴权，把实例绑到 `0.0.0.0` 的风险由你自行承担；远程访问管理器时也建议套一层 HTTPS 反向代理。

## 使用

- **发送 / 排队**：Enter 发送，Shift+Enter 换行。运行中再发送会自动作为 steering 消息排队；底部会显示排队数量。对话框右侧始终只有一个图标按钮，含义随状态变化：空闲且有内容 = 发送，生成中且输入为空 = 停止，生成中且有内容 = 排队发送，空闲且无内容 = 灰色禁用。
- **/指令与自动补全**：输入框以 `/` 开头时会在上方弹出补全菜单，也可以点附件按钮旁边的 `/` 按钮打开完整列表（不会吞掉已输入的草稿；选中指令后按钮隐藏，清空输入后恢复）。列表包含 Web 内置指令和 pi 的扩展命令 / 提示模板 / 技能（启动时通过 `get_commands` 拉取）。↑↓ 选择、Tab 补全、Enter 补全或执行、Esc 关闭。Web 内置：`/new` 新对话、`/model [provider/model]` 切换模型、`/thinking <level>` 设置思考强度、`/compact [说明]` 压缩上下文、`/settings` 打开设置、`/stop` 停止生成、`/help` 浏览全部指令（这几个是 pi 的 TUI 内置命令，RPC 模式下不生效，所以在 Web 端实现）；其余 `/名称`（扩展命令、提示模板、`/skill:名称`）原样作为 prompt 发给 pi 执行，未知指令也会照常发送。`/model` 和 `/thinking` 的参数也支持模糊补全。
- **目标（/goal）**：装了 `pi-agent-goal` 扩展时，`/goal` 是 Web 内置指令：从补全列表选中或直接输入 `/goal` 会打开目标面板（没有目标时是新建表单，提交后交给 pi 起草目标与验收标准；已有目标时是详情 + 操作按钮）。目标存在时输入框上方常驻一条目标条：状态（进行中 / 已暂停 / 已完成）、验收 / 完成 / 阻塞计数、当前工作，点「详情」看完整验收标准与约束，「暂停 / 继续」直接生效。`/goal status|<objective>|start|pause|resume|edit|complete|clear|import` 手敲时仍然交给 pi 执行（保存、确认框、编辑器都由扩展负责），`status` 只打开面板、不打扰 pi；pi 起草后的评审对话框会带上目标与验收标准（扩展的 `select` 只传标题，正文从 `propose_goal_draft` 的参数里补）。目标状态从会话分支上的 `goal-state` 条目读取（只读的 `get_entries`），所以切换会话、刷新页面、切换分支都能对上；拿不到结构化状态时退回扩展推来的纯文本 widget。
- **图片**：点输入框左侧的附件按钮选图，也可以直接粘贴（Ctrl+V / 长按粘贴）或把图片拖进页面。附件在发送前显示缩略图，可单张移除；发送后点图片可全屏预览（Esc / 点击关闭）。pi 会自动压缩并按模型能力处理图片，不支持视觉的模型会在 pi 侧报错。
- **设置（DPI 缩放 / API Key）**：侧边栏左下角（连接状态右边）的设置按钮打开面板。「DeepSeek API Key」可以直接填/换/清（写进 pi 的 `auth.json`，和终端 pi 共用，详情见上面「配置模型凭据」）。拖动「界面缩放」滑轨（80%–200%，默认 100%）缩放整个界面——字号、间距、圆角、图标、输入框、图片一起按比例变化（实现上改 `html` 的根字号，CSS 尺寸全部用 `rem`），相当于系统 DPI 缩放。比例保存在本机 localStorage；旧版的「字体大小（px）」会自动换算成对应比例。手机上侧边栏是抽屉，先点左上角 ☰ 打开它。
- **手机输入**：软键盘弹出时页面高度跟随可视视口收缩（`interactive-widget=resizes-content`，并以 `visualViewport` 兼容旧浏览器），输入框不会被键盘盖住；点击输入框周围的空白区域也会聚焦输入框（`pointerdown` 就抢焦点，光标落到末尾）。手机上不自动聚焦输入框，页面也不会自动进全屏——这两件事都会在软键盘打开的瞬间改布局/视口，安卓上会变成「键盘弹出来了，但没有光标、也打不进字」。视口高度只在真的变了才重写（键盘动画一帧一个 resize，反复重排会晃断输入法连接），焦点要是被别的东西悄悄抢走，下一帧会自动抢回来。
- **全屏**：右上角全屏按钮手动切换全屏（Fullscreen API，`navigationUI: "hide"`，全屏时按钮高亮、图标变成「收起」）。进页面不自动请求全屏，点击 / 按键等普通手势也不会触发，只有这个按钮能进入——自动全屏会改布局和视口高度，撞上软键盘的打开动画，安卓上容易出现「键盘弹出来了，但没有光标、也打不进字」。不支持的浏览器（如 iPhone Safari 对普通元素）不显示这个按钮。
- **扩展交互**：扩展的 `select` / `confirm` / `input` / `editor` 会弹成真正的对话框（选项列表、确认、单行输入、多行编辑器），回答按 RPC 协议发回 pi；Esc / 点击遮罩 / 取消按钮 / ✕ 都是「取消」。多个请求会排队依次弹出；同一个会话在多个页面打开时，一处回答后其它页面的对话框会自动关掉。`notify`（按 info / warning / error 着色）、`setStatus`、`setTitle`、`setWidget`（输入框上方 / 下方的只读块）、`set_editor_text`（把文字填进输入框）也是生效的。
- **刷新 / 断线重连**：pi 正在生成时刷新页面或切走再回来，新页面会立即恢复「生成中」，并回放已经收到的半截回复，后续增量继续追加。服务端在 `bridge_snapshot` 里重建当前 assistant 消息（pi 的 `get_messages` 只包含已完成的消息，`message_update` 只有增量）。如果 pi 此刻正在等一个扩展交互回答，快照里也会带上它，新页面把这个对话框重新弹出来（否则 pi 会一直停着等一个已经不存在的页面）。
- **关掉页面再打开**：client id 存在 `localStorage`，关掉标签页不会丢，重新打开会接回原来那个还在跑的 pi 进程，同样恢复「生成中」和半截回复（这一点和刷新一致）。
- **运行中标记**：侧边栏里正在跑 run 的会话带脉动黄点和「运行中」；点它会接管那个 pi 进程（即使它是在另一个标签页/另一台设备上开的），不会另起一个进程去抢同一个会话文件。关掉页面时正在跑的任务不会被杀掉，仍在跑的进程也不会被空闲回收。
- **停止**：运行中且输入框为空时，右侧按钮变成停止图标（方块），点击发送 `abort`。
- **新建对话**：左上角「＋ 新对话」。
- **切换会话**：左侧列表按更新时间排序，点击即切换并回显历史；当前会话高亮。
- **删除会话**：鼠标移到侧边栏条目上（手机上一直显示）右上角出现 ✕，点击后弹确认框，确认即从磁盘删除该 `.jsonl`。正在跑 run 的会话不能删（先「停止」）；删掉当前会话时会先把 pi 进程切到新会话再删，界面回到空对话，不会让进程把已删文件重新写出来。`DELETE /api/sessions?path=…&client=…` 只接受会话目录内的 `.jsonl`（`PI_WEB_SESSION_DIR` 之外一律 400）；服务端还会断开其它打开着这个会话的空闲 pi 进程，免得它们继续往已删文件里追加。
- **模型选择器**：右上角按钮显示当前模型；点开是可搜索的菜单，按 provider 分组、当前模型打勾，↑↓ 移动、Enter 选择、Esc / 点外面关闭，切换直接作用于当前 pi 进程，不写入全局配置。
- **思考强度**：收在模型菜单底部的「思考强度」里，默认不展开（顶栏只在开启时多一个小圆点）；展开后是一根覆盖全部等级的滑块，拖动只预览、松手才提交，也点等级标签直接切换。
- **代码块**：右上角 Copy 按钮复制原始代码。
- **工具调用**：每个调用一张卡片，状态点为运行中（黄色脉冲）/ 成功（绿色）/ 失败（红色），点击卡片头部展开输出；失败的工具调用也默认折叠，不会自己撑开。
- **过程折叠**：模型每次给出正文时，这段正文之前（上一条正文之后）的思考和工具调用会收进一个「过程」折叠块，只留正文在页面上；点「过程」那一行可以展开看细节。同一轮的多条 assistant 消息渲染在同一个气泡里、跨消息的思考和工具调用也装在同一个「过程」里；只有出过正文之后再有新的思考和工具调用才会开下一个「过程」。流式过程中显示为「处理中…」并自动展开，正文出现后自动收起（手动展开过的会保持展开）。回到一个仍在运行的会话（刷新、断线重连、接管别的标签页的进程）时，历史里最后那段「过程」就是这次 run 正在做的事，会保持展开并标成「处理中」——即使 pi 此刻正在跑工具、`bridge_snapshot` 里没有半截消息；等 run 结束后再进来才恢复成折叠的历史。
- **底部状态栏**：流式状态、排队数、token 用量、花费、输出速度（t/s）、缓存命中率，以及上下文占用的环形进度条（只显示百分比，占用高时变黄/红）。

## 安全说明

设置面板里保存的 API Key 写在服务器本地的 pi 凭据文件 `~/.pi/agent/auth.json`（权限 0600，和终端 pi 共用），接口只回打码后的值，不会把明文发回浏览器。但服务本身**没有鉴权**，而 pi 拥有执行 shell 命令、读写文件的权限。默认只绑定 `127.0.0.1`。要从手机或别的机器访问，请走 `ssh -L` 端口转发或带认证的反向代理，不要把端口直接暴露到公网或不可信局域网。

管理器能启停进程、改工作目录和监听端口，权限比单个 pi-web 更大：脚本默认用 `alpaca` / `Yakamoz123` 登录并绑定 `0.0.0.0:80`，**请先改密码**；没有设置密码时只允许绑 `127.0.0.1`。登录态是 `HttpOnly` + `SameSite=Lax` 的会话 Cookie，不会把密码放进 URL。

## 测试

```bash
npm install        # 只安装 jsdom（测试用）
npm test           # thinking-render + process-fold + history-render + image-attach + settings-font + settings-key + provider-key + mobile-input + slash-commands + goal + model-picker + delete-session + reconnect + reopen + fast-load + fullscreen + extension-ui + bootstrap + manager + manager-ui + base-path + ui-smoke
```

除最后一项外，其余测试都不调用模型（管理器测试会启动真实的 manager 与 pi-web 子进程，但不会拉起 pi）：

- `test/thinking-render.mjs`：思考块的展开 / 折叠与预览；
- `test/process-fold.mjs`：一轮回复里思考 + 工具调用收进一个「过程」折叠块（正文出现时自动收起、点击展开、用户展开状态在流式重绘中保留、一轮结束与历史回显全部折叠、回到运行中的会话时最近一段过程保持展开）；
- `test/history-render.mjs`：切到长历史会话时的渲染性能（120 条消息只读几次 `scrollHeight`，不再是每条一次同步重排；长会话启用 `content-visibility` 的 dense 模式）；
- `test/image-attach.mjs`：启动真实 server + 假 pi（`test/fake-pi.mjs`），验证粘贴图片 → 缩略图 → 发送 → `prompt.images` 透传，以及服务端对 mimeType、base64、数量和非 prompt 命令的拒绝；
- `test/settings-font.mjs`：设置面板与「界面缩放」滑轨（根字号实时变化、80%–200% 夹紧、持久化、旧版 `fontSize` 迁移、恢复默认、Esc 关闭）；
- `test/mobile-input.mjs`：软键盘视口（`--app-height` 跟随 visualViewport、浏览器自己做了 resizes-content 时也能判出键盘、高度没变不重写样式）、`pointerdown` 点按聚焦与光标落位、焦点被抢走后自愈、防止 .messages 横向滚动；
- `test/slash-commands.mjs`：`/` 指令菜单与自动补全（列出 Web 内置与 `get_commands` 返回的扩展命令 / 提示模板 / 技能、模糊过滤、Enter / Tab 补全、`/model` 参数补全并发送 `set_model`、`/compact` 说明透传、`/new` 本地执行、触屏按下 / 滑动不误选、Esc 关闭后原样发送）；
- `test/goal.mjs`：`/goal`（真实 server + 假 pi 的 `FAKE_PI_GOAL` 模式）—— 输入 `/goal` 打开目标面板而不是把用法丢进 toast、面板提交后以 `/goal <objective>` 交给 pi 起草并从会话分支的 `goal-state` 条目渲染目标条、目标条上的暂停 / 继续、`/goal status` 只读面板不打扰 pi、详情里的开始 / 完成 / 清除；
- `test/model-picker.mjs`：模型选择器与思考强度滑块（默认不展示思考、菜单分组 / 搜索 / ↑↓ + Enter 切换模型、展开后才出现滑块、拖动只预览松手才发 `set_thinking_level`、Esc / 点外面关闭、思考开启时按钮显示圆点）；
- `test/stats-bar.mjs`：底部状态栏（tokens / 花费 / 上下文环形图只留百分比且 dashoffset 与占用一致、高占用变色、流式期间估算 t/s、`message_end` 后换成实测 t/s、缓存命中率按 usage 计算）；
- `test/delete-session.mjs`：侧边栏删除会话（删除按钮渲染、确认框取消 / Esc 不发请求、确认后 `DELETE /api/sessions` 带对 path 与 client、运行中的会话拒绝删除、删除当前会话先 `new_session` 再删并回到空对话），以及真实 server 上的行为（越界 / 非 `.jsonl` 400、删除落盘、重复删除 404、运行中 409 且 run 结束后可删并断开空闲进程）；
- `test/reconnect.mjs`：真实 server + 流式假 pi，验证刷新页面后恢复「生成中」、回放半截回复、后续增量继续追加且不重复；
- `test/reopen.mjs`：同上，但模拟**关掉标签页**（sessionStorage 丢失、只剩 localStorage）再打开：接回同一个 pi 进程、侧边栏「运行中」标记、另一个浏览器点运行中的会话接管进程、结束后标记消失、多标签页仍各自独立。
- `test/fast-load.mjs`：进入历史会话的速度回归——服务端预热的 pi 进程会被第一个标签页接管、接管后自动补一个替身（假 pi 模拟 1.5s 冷启动，用耗时判断走没走预热池；`PI_WEB_PREWARM=0` 时回到冷启动）；会话列表摘要有缓存，但文件修改 / 删除后必须失效。
- `test/fullscreen.mjs`：全屏（stub 的 Fullscreen API）——支持时按钮出现、进页不自动请求、普通点击 / 按键不触发、点按钮进入并同步按钮状态、点按钮退出、退出后普通点击也不自动进入、不支持全屏的浏览器隐藏按钮且不请求。
- `test/extension-ui.mjs`：扩展交互（真实 server + 假 pi 的 `FAKE_PI_UI` 模式）——`notify` 着色、`setWidget` 上下两块、`set_editor_text` 填输入框；`select` 的选项渲染 / ↑↓ 焦点 / 数字键选择、`confirm` 的确认按钮、`input` 的 Enter、`editor` 的 prefill 与 Ctrl+Enter，并把 value / confirmed 原样送回 pi；Esc / 遮罩 / 取消按钮 / ✕ 都回 `cancelled`；刷新接管时未回答的请求从 `bridge_snapshot` 重放，回答后旧页面的对话框自动关闭且重连不再弹。
- `test/settings-key.mjs`：设置面板里的 DeepSeek API Key（未配置状态、保存后打码并清空输入框、空值不发请求、回车保存、清除要确认、识别「来自环境变量」、保存失败保留输入）；
- `test/provider-key.mjs`：真实 server + 假 pi 的 API Key 端到端（写进 `auth.json` 且格式被 `pi auth print-api-key` 认可、权限 0600、首尾空白裁剪、响应与 GET 都不含明文、其它 provider 凭据不被覆盖、空对话标签页保存后进程被换掉、清除只删 deepseek、未知 provider / 非字符串 / 超长 / 坏 JSON 全部 400）；
- `test/bootstrap.mjs`：`./piweb.sh install` 的幂等逻辑（`--dry-run` 不执行安装、`PI_WEB_PLUGINS_FILE` 里注释 / 空行 / 空白被忽略、已装的报「已安装」、没装过的报「将安装」、`--no-plugins` / `--no-pi` 各自生效、未知参数报错、缺 pi 时只提议安装不联网）。
- `test/manager.mjs`：管理器控制层（真实 manager + 真实 pi-web 子进程，不调用模型）—— 实例 cwd / 端口校验、启动与 `/api/info` 体检、运行中改 cwd 标记 needsRestart 且重启生效、日志接口、SIGKILL 后自动重拉、管理器自己被 SIGKILL 后接管存活实例、按 cwd / 端口接管手动启动的实例、运行中删除 409 / force 删除、门户应用 `/api/apps` 增删改查与 URL 校验、`/a/<id>/` 外部应用中继（原样转发路径与查询串、缺斜杠重定向、未开代理 404）、登录 401 / 会话 Cookie / 退出失效、非回环地址无密码启动拒绝、有密码时可绑非回环地址、`/i/<id>/` 反向代理页面 / 静态资源 / API / 未登录跳转。
- `test/manager-ui.mjs`：门户 / 管理器网页控制台的 DOM 测试（jsdom + 假 API）—— 应用页签只列外部应用（不收纳 pi-web 实例）、实例列表一级一行 + 选中才展开详情（同一时间只展开一个）、状态 / cwd / 地址链接、启动停止按钮、外部应用增删改、编辑表单预填与 PATCH（cwd + restart）、日志弹窗、删除确认后带 force 的 DELETE、401 登录门与错误 / 正确密码。
- `test/base-path.mjs`：反向代理子路径——页面在 `/i/<id>/` 下时，fetch / EventSource 自动带上 `/i/<id>` 前缀，静态资源使用相对路径。

`test/ui-smoke.mjs` 会启动真实 server 和真实 `pi` 进程，在 jsdom 里加载页面并驱动 UI，覆盖：

1. 模型列表与会话状态加载；
2. 发送提示 → 回复分多个片段逐步渲染（流式）；
3. 助手使用 bash 工具，工具卡片最终状态为成功且包含命令输出；
4. 代码块渲染与 Copy 按钮写入剪贴板（模型这一轮没输出代码块时降级为警告，不算失败）；
5. 新建对话清空界面；
6. 从侧边栏切回旧会话并恢复历史；
7. 全程无未捕获的运行时错误。

注意：`ui-smoke` 会真实调用一次模型（产生少量费用），并依赖本机 pi 的默认 provider 可用；其余测试不需要模型。

测试不会污染真实会话：`ui-smoke` 把 `PI_WEB_SESSION_DIR` 指到系统临时目录（server 会把它同步成 pi 的 `PI_CODING_AGENT_SESSION_DIR`），跑完连目录一起删掉。如果之前留下的冒烟测试会话已经堆进侧边栏，跑 `npm run purge:smoke-sessions` 清理（只删「单条用户消息、内容就是冒烟提示词」的会话，真实对话不动）。

## 首版范围

已实现（对应验收标准）：

- [x] 本地 dev server 启动、页面加载无脚本错误
- [x] 新建会话、发送消息、接收并显示回复（模型/凭据复用 pi 配置，前端无密钥）
- [x] 回复流式渲染（`text_delta` 增量）
- [x] 会话列表、切换、历史回显（读取 pi 的会话文件）
- [x] Markdown、代码块、代码复制
- [x] 工具调用过程与结果卡片（运行中 / 成功 / 失败）
- [x] 图片：粘贴 / 拖拽 / 选择文件，缩略图预览、全屏查看，图片随 `prompt` 一起发给 pi
- [x] 设置面板：界面缩放滑轨（80%–200% DPI 缩放，持久化到 localStorage）
- [x] 桌面布局可用；≤820px 时侧栏变抽屉
- [x] 全屏：右上角按钮手动切换（不自动进入）
- [x] 会话删除（侧边栏 ✕ + 确认框，`DELETE /api/sessions`，运行中的会话不可删）
- [x] 扩展交互弹窗（select / confirm / input / editor，刷新后重放未回答的请求）+ `notify` / `setStatus` / `setTitle` / `setWidget` / `set_editor_text`
- [x] `/goal`（pi-agent-goal 扩展）：目标面板（新建 / 详情 / 操作）、输入框上方的目标条、评审对话框显示草案正文
- [x] README（安装、启动、配置、环境变量）
- [x] 独立管理器（控制层）：网页控制台、每实例工作目录 / 监听地址 / 端口、启停 / 重启 / 日志、崩溃自动重拉、管理器重启后接管旧实例、用户名密码登录
- [x] 单端口统一入口：管理器可绑 80，实例通过 `/i/<id>/` 反向代理访问（页面 / 静态资源 / API / SSE）
- [x] 门户：应用 / pi-web 实例两个页签；外部网站子应用可手工登记（`apps.json`），可选用 `/a/<id>/` 反向代理接入统一端口与登录；pi-web 实例只在实例页签里管理

首版未实现（需要你确认是否纳入下一版）：

- [ ] 多用户 / 角色权限（管理器目前是单账号登录；pi-web 本身仍无鉴权）
- [ ] 一个标签页多个并发会话（当前 1 标签页 = 1 个 pi 进程 = 1 个活动会话）
- [ ] 刷新或断线发生在生成中途时，可能丢掉已渲染的部分文本（`message_end` 后会补全）
- [ ] 从文件路径（`@图片`）直接附加、拖拽整目录
- [ ] 更多设置项（主题、发送快捷键、消息密度）
- [ ] slash 命令、`@文件` 补全、prompt 模板/skill 选择器
- [ ] 会话重命名 / fork / 分支树视图
- [ ] 手动压缩上下文、重试控制的 UI 入口（`compact` / `abort_retry` 后端已放行）
- [ ] 多工作目录切换（当前会话列表只列启动目录的会话）
- [ ] 真实浏览器（Chromium/Safari/Firefox）与移动端的像素级验证：本环境只有 jsdom，布局与交互已在 DOM 层验证，视觉需你在浏览器里过一眼
- [ ] HTTPS / 部署脚本 / Docker

## 目录结构

```
pi-web/
├── server.js          # HTTP + SSE + pi RPC 桥接
├── manager.js         # 独立控制层：实例启停 / 体检 / 网页控制台
├── piweb.sh           # install / start(管理器) / stop / status / logs / run / instance…
├── package.json
├── docs/
│   └── project/design/
│       └── manager-portal-ux.md # 门户信息架构 / 实例面板设计决策
├── tools/
│   ├── plugins.txt    # 初始化一起安装的 pi 插件（一行一个源）
│   ├── manager-password.mjs # 生成管理器登录密码哈希
│   └── freeze-probe.sh
├── web/
│   ├── index.html
│   ├── styles.css
│   ├── app.js         # 事件渲染、会话、模型、发送逻辑
│   └── markdown.js    # 无依赖 Markdown 渲染（先转义，防注入）
├── web-manager/
│   ├── index.html     # 管理器控制台
│   ├── styles.css
│   └── app.js
├── lib/manager/
│   ├── config.js      # 管理器参数 / 路径 / 登录凭据
│   ├── store.js       # instances.json 校验与原子写
│   ├── apps.js        # 门户应用清单（apps.json）校验与原子写
│   ├── process.js     # pid / 端口 / /api/info 探测
│   ├── supervisor.js  # 确定性状态机（启停 / 体检 / 退避重拉 / 接管）
│   ├── proxy.js       # /i/<id>/ 反向代理（页面 / API / SSE）
│   ├── auth.js        # 用户名密码、scrypt、会话、登录限流
│   └── routes.js      # 管理器 API、登录与代理路由
└── test/
    ├── fake-pi.mjs      # 测试用假 pi RPC 进程
    ├── manager.mjs      # 管理器集成测试（控制层 / 反向代理）
    ├── manager-ui.mjs   # 管理器控制台 DOM 测试
    ├── base-path.mjs    # 实例页面在 /i/<id>/ 下的 API 前缀
    ├── thinking-render.mjs
    ├── process-fold.mjs
    ├── history-render.mjs # 长历史会话切换时的布局读取次数
    ├── image-attach.mjs
    ├── settings-font.mjs
    ├── settings-key.mjs # 设置面板里的 DeepSeek API Key
    ├── provider-key.mjs # API Key 落盘 / 注入 / 清除
    ├── mobile-input.mjs
    ├── slash-commands.mjs # / 指令菜单与自动补全
    ├── goal.mjs          # /goal 目标面板与目标条
    ├── stats-bar.mjs     # 状态栏：环形上下文、t/s、缓存命中率
    ├── delete-session.mjs
    ├── reconnect.mjs
    ├── reopen.mjs       # 关掉标签页再打开还能接回同一个 pi 进程
    ├── fast-load.mjs    # 预热进程复用 / 会话摘要缓存失效
    ├── fullscreen.mjs   # 全屏按钮（仅手动，不自动进入）
    ├── extension-ui.mjs # 扩展交互弹窗 / 刷新后重放
    ├── bootstrap.mjs    # piweb.sh install 初始化 / 插件幂等
    └── ui-smoke.mjs     # jsdom + 真实 pi 的端到端冒烟测试
```

## 已知取舍

- 采用 SSE + POST 而不是 WebSocket：服务端零依赖、天然单向流、断线自动重连；代价是命令没有双向推送通道（对当前命令集足够）。
- 每个标签页一个 pi 进程：隔离简单、崩溃互不影响；代价是内存占用随标签页增加。
- 服务端预热一个空闲 pi 进程（约 140MB）：打开页面 / 新标签页不用等约 2 秒的冷启动；内存紧张时设 `PI_WEB_PREWARM=0` 关掉。
- HTML 全部先转义再渲染 Markdown，模型输出不会注入脚本。
- 门户里的外部应用默认只登记地址、不经过管理器代理：任意网站未必支持子路径部署，透明反代会把相对资源打回根路径。需要单端口 + 统一登录时，可以勾选「通过门户反向代理访问」并让应用用子路径部署（Vite 设 `base=/a/<id>/`，静态资源 / 内部 API 都要用 base 前缀），或者在反向代理层把站点挂到同一域名下。pi-web 实例例外，它自带 BASE_PATH，走 `/i/<id>/` 由管理器代理。
