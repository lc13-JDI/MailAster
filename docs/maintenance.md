# MailAster 维护与其他客户端

下列开发命令从仓库根目录执行。日常安装和绑定请见[使用说明](../README.md)。在其他客户端接入已安装的 MailAster，可直接查看[stdio 配置示例](#其他客户端的本地配置)。

## 公开测试包

`install.command` 从 `distribution/` 安装随仓库分发的固定程序包，并将 Codex 插件来源复制到用户的安装目录。包内的 README 记录构建时的候选版状态，当前安装步骤见[仓库首页](../README.md)。安装器优先复用签名、摘要符合要求且附有许可证的官方 Node.js，否则下载并校验指定版本。要检查随仓库提供的包，运行下方命令。

```sh
(cd distribution && shasum -a 256 -c SHA256SUMS)
```

`0.1.0-dev.13` 面向运行 macOS 26 或更新版本的 Apple 芯片 Mac。包的 SHA-256 为 `a1aa1ae57cf2203ca682af4f0a91b65201242c4e71b1fbe0f39853e986bceb17`。用户安装后，CLI 位于 `~/Library/Application Support/MailAster/bin/mailaster`。手动配置其他客户端时，先把这个路径存入终端变量。

```sh
mailaster_bin="$HOME/Library/Application Support/MailAster/bin/mailaster"
```

[公开包](../distribution/mailaster-0.1.0-dev.13.tgz) · [校验清单](../distribution/SHA256SUMS) · [源码与安装器](../install.command)

## 从源码制作开发包

开发环境使用 macOS arm64、官方签名的 Node.js 22.23.1、npm 10 和 Xcode Command Line Tools。协议测试还需要 Python 3 和 OpenSSL。以下命令构建源码，运行自动化测试，再将生成的开发包安装到隔离目录，检查 CLI 和 stdio 重连。

```sh
npm ci --ignore-scripts
npm run build
npm test
npm run pack:local
npm run verify:install -- --offline
```

`npm run pack:local` 的开发包位于 `artifacts/`，重建后启动器的签名身份可能变化。先用合成邮件、隔离邮箱和模拟卡片验证各次修改。排版调整可在本机离线对照已有 HTML 和生成的邮件头。把需要真实绑定的改动合在一次候选发布中。

### 复用已有签名

在发布者的 Mac 上先运行 `node scripts/build-local-release.mjs reuse`。该命令重新构建邮件程序（worker），只接受已登记发布者对相同程序的有效签名，不调用签名工具。成功时输出可安装的包及其摘要。程序没有可用签名时返回退出码 2，并打印待核对的摘要。同版本已有不同程序或签名损坏时检查错误并停止，不能覆盖原包。自动流程不要在失败时转调 `sign`。

发布者首次运行 `enroll` 时，会在本机钥匙串中生成不可导出的签名密钥。后续只在新 worker 定稿后，由发布者在自己的前台终端执行一次 `sign`，核对摘要并通过系统验证。若首次登记中断但钥匙串已创建密钥，用 `sign` 接续。固定启动器用内置公钥验证 worker，常规升级沿用已有钥匙串授权。验收通过后用同一份包更新日常插件。重装、日常收发邮件都无需发布签名。

```sh
node scripts/build-local-release.mjs enroll    # 首次制作
# 以后更新功能并提升版本号后，在终端执行
node scripts/build-local-release.mjs sign
```

固定包输出到 `artifacts/local-publisher/`。若需在开发机手动安装和注册 stdio，可使用以下独立前缀。以后的更新沿用这个前缀、原账号目录和首次登记的启动器。默认账号目录为 `~/.mailaster`，已有安装继续使用原 `MAILASTER_CONFIG_DIR`。用公开安装器装过插件的用户可跳过这段手动注册。

```sh
install_dir="$HOME/.local/mailaster"
release_version=$(node -p 'require("./package.json").version')
npm install --offline --global --prefix "$install_dir" --ignore-scripts --no-audit --no-fund "$PWD/artifacts/local-publisher/mailaster-$release_version.tgz"
mailaster_bin="$install_dir/bin/mailaster"
"$mailaster_bin" --help
# 第一次注册时使用。升级沿用已有注册及原有账号目录。
codex mcp add mailaster --env "MAILASTER_NODE=$(command -v node)" --env "MAILASTER_CONFIG_DIR=${MAILASTER_CONFIG_DIR:-$HOME/.mailaster}" -- "$mailaster_bin"
```

重开 Codex 聊天，用「列出 MailAster 已绑定的账号」验证连接。手动安装的原生 CLI 默认从 PATH 查找 Node。图形客户端找不到正确版本时，可在其环境设置中用 `MAILASTER_NODE` 指定该官方 Node 的绝对路径。公开安装器的 `bin/mailaster` 会自动选用安装目录中的 Node，图形客户端也可直接调用。[Codex 的 stdio 配置](https://developers.openai.com/codex/mcp/)

先运行 `npm run build` 生成共享的审阅界面，再将 `node scripts/chat-probe.mjs` 注册为临时 stdio 服务。它只提供模拟卡片和表单，不连接邮箱。每次变更桌面宿主后，在新聊天中分两轮验证，每轮只调用一次 `preview_card`。同一轮的多次调用可能只显示一张卡片。第一轮点击取消并核对零投递。第二轮从总览进入第 36 封，核对原信末尾的「原文结束」，把「周五」改为「周四」，往返翻页核对后点击模拟发送本封。确认剩余 35 封仍可操作，再取消。私有回传应显示修改正确、4 行、含空行、零投递。若卡片无法显示，用 `preview_form` 的默认模式和 `extended: true` 比较表单效果。另行核实无交互调用不能提交。回环协议测试使用构建后的 `npm test`。历史投递脚本仅用于隔离测试与只读核查。

### 验证公开安装器和 Codex 插件

更新公开程序包时须使用新版本号，同步 `distribution/SHA256SUMS`、`install.command` 和 `scripts/public-macos/install.mjs` 中的文件名与摘要。插件版本在 `codex-marketplace/plugins/mailaster/.codex-plugin/plugin.json`，握手时预期的服务版本在 `scripts/verify-codex-plugin.mjs`。相应的包名与最低系统版本用 `tests/security/public-install.test.ts` 核对。

从 GitHub 下载仓库 ZIP 并解压，然后在源码仓库中运行下方命令，将 `public_checkout` 改为实际解压目录。验收脚本需要原始下载目录，其中不能有 `.git` 或 `node_modules`。它会创建隔离的用户目录和 Codex 配置，运行安装入口，检查插件发现、移走下载文件后的两次空账号连接，以及卸载后账号文件的保留情况。

```sh
public_checkout="$HOME/Downloads/MailAster-main"
desktop_codex=$( . ./scripts/public-macos/find-codex.sh && find_codex )
test_tmp=$(mktemp -d "${TMPDIR:-/tmp}/mailaster-public.XXXXXXXX")
TMPDIR="$test_tmp" node scripts/verify-codex-plugin.mjs --codex "$desktop_codex" --install "$public_checkout/install.command"
```

成功后可用 `rmdir "$test_tmp"` 清理空目录。若中断，脚本会打印保留的测试目录。保持同一 `TMPDIR`，将 `--install 路径` 改为 `--resume 保留的测试目录` 即可接续。此脚本通过桌面 Codex 的 app-server 调用工具，测试范围见[公开安装验收记录](../PLAN.md#从公开首页下载后的验收)。

已有项目级注册时，先确认用户插件指向原账号、日志和下载目录，并在项目外的新聊天验证版本和绑定。项目里的手工注册可能遮住同名插件。切换前备份项目的 `.codex/config.toml`，只撤下旧 MailAster 服务、对应的环境变量段和专门禁用该插件的设置，保留其他项目配置。原服务若有只读或仅草稿限制，先核对插件的权限是否一致。重开项目聊天，确认只有一个预期服务，检查版本、工具清单与原绑定。上述脚本只在临时项目中演练切换，不会迁移实际项目。

### 在独立目录验收三家邮箱

脚本检查支持收发的三种预设 `qq`、`fudan` 和 `163`。仅收信的 `fudan-mail` 需按下方绑定示例单独检查。

在仓库根目录运行 `bash scripts/setup-acceptance-macos.sh`，默认使用本机发布者刚制作的固定版本包。也可显式指定受支持的固定签名包路径；普通逐版本临时签名包通过 `npm run verify:install -- --offline` 做隔离开发测试。验收程序按版本安装；首次验收使用 `~/.mailaster-acceptance/accounts/` 保存账号。已有绑定的验收环境可运行 `bash scripts/setup-acceptance-macos.sh --existing-config /原账号目录 /固定安装包.tgz`，沿用三个别名、钥匙串引用和投递回执。脚本优先采用显式指定的目录，自动查找遇到多套历史绑定时会请你选定原目录。

维护者要在独立 macOS 用户下验收，可以把脚本和对应的本地 `.tgz` 复制到同一目录，再从该目录运行 `bash setup-acceptance-macos.sh ./包文件名.tgz`。账号使用当前登录用户的钥匙串，须在该用户会话中核验。

## 账号与本机确认

下面列出四种邮箱的绑定示例。只需执行对应的命令，别名可自选。QQ 与 163 使用客户端授权码，两种复旦邮箱使用各自的客户端专用密码。在弹出的本机窗口中填写，认证通过后保存到 macOS 钥匙串。

| 预设 | 地址后缀 | 连接检查和权限 |
| --- | --- | --- |
| `qq` | `@qq.com` | QQ 个人邮箱，检查 IMAP 和 SMTP，支持收信、草稿和审阅后发送 |
| `163` | `@163.com` | 网易 163 邮箱，检查 IMAP 和 SMTP，支持收信、草稿和审阅后发送 |
| `fudan` | `@m.fudan.edu.cn` | 复旦大学云邮箱，检查 IMAP 和 SMTP，支持收信、草稿和审阅后发送 |
| `fudan-mail` | `@fudan.edu.cn` | 复旦大学电子邮箱，仅检查 IMAP。支持列文件夹、检索、读取、下载附件和单封标为已读，SMTP 显示 `disabled`。不提供恢复未读、草稿、发信或其他邮箱变更 |

```sh
"$mailaster_bin" account add qq-test qq
"$mailaster_bin" account add campus-test fudan
"$mailaster_bin" account add faculty-test fudan-mail
"$mailaster_bin" account add netease-test 163
"$mailaster_bin" account check campus-test
"$mailaster_bin" account check faculty-test
"$mailaster_bin" account reauth campus-test
```

换码时沿用别名，验证成功后切换凭据。旧版 IMAP 配置可用 `account reauth 别名 预设` 重新绑定；原有加密文件由本人决定何时删除。账号元数据、待审请求和投递状态默认位于 `~/.mailaster`。解除绑定用 `account remove 别名`；卸载 npm 包仅移除程序。服务商端撤销授权码需到该邮箱的安全设置完成。

从旧开发签名首次迁到固定启动器时，在自己的终端对原别名执行 `"$mailaster_bin" account authorize-upgrade 别名`。如 macOS 提示，选择「始终允许」，再用 `"$mailaster_bin" account authorize-upgrade 别名 --check-only` 静默确认。原邮箱授权码和投递回执都沿用。后台读信始终关闭钥匙串弹窗。以后更新经过同一发布者签署的邮件逻辑时，启动器的字节与钥匙串身份保持一致。若更换原生启动器、固定的 Node 运行时或本机发布者身份，需要重新认可新的程序身份。维护者的公钥、固定启动器和签名工具保存在 `~/.local/share/mailaster-publisher/`。

dev.13 的原生启动器增加了第四种钥匙串绑定。发布机在原登记目录内分别保存 `mailaster-host-v2` 和 `host-v2.sha256`，保留上一代启动器及其摘要。由 dev.12 升级时可用管理菜单 **7** 对需要授权的别名执行上述操作。日常查信不会弹出授权窗口。

### 聊天审阅与投递

以下操作仅适用于 QQ、网易 163 和复旦大学云邮箱。

升级后在目标项目创建空白聊天。切换前创建的聊天可能仍保留旧工具列表。先检查是否有 `forward_email`、`delivery_status` 和 `stop_delivery`，并确认没有 `submit_internal`。若缺少新工具，核对项目的 `.codex/config.toml` 和插件实际加载版本，暂缓准备投递。已有的审阅请先查原编号，避免跨会话重复准备。

发送只在支持 MCP Apps 的交互式桌面宿主开放。宿主检查覆盖签名程序与启动进程链。工具声明使用 [MCP Apps 的界面资源与应用可见性](https://developers.openai.com/plugins/reference)，单次卡片令牌只放在组件元数据中。服务依赖宿主隔离卡片私有信息、限制工具调用来源并如实传递用户操作。协议本身不提供真人身份证明。普通 CLI、无交互进程、第三方 MCP 客户端和历史互发授权均不能投递。账号登录和发布签名保持原有身份验证。

dev.17 的 `send_email` 保留原有调用方式。不同主题、正文或附件的多封新信使用一次调用，每批一个发件账号，每项一个收件人。示例中的地址只用于隔离测试。

```json
{
  "account": "demo",
  "messages": [
    {"to": "one@example.com", "subject": "第一组", "body": "周四见。"},
    {"to": "two@example.com", "subject": "第二组", "body": "周五见。", "attachments": ["说明.txt"]}
  ]
}
```

`messages` 与顶层收件人、主题、正文、附件、投递模式或名单文件互斥。仅当用户明确指定新地址时，才传入原有的 `confirm_new_recipient`。有冲突的重复地址和超过额度的批次不能提交。已有 `individual_bodies` 仍可处理只改变正文的名单。

`src/review-host.ts` 中的 `ReviewHost` 负责宿主身份校验、界面能力和选取本地附件。只接入已核验的 Codex 启动链。系统文件选择器接收固定提示，服务端只向卡片返回文件名、大小及本页有效的引用。卡片不能指定任意新路径。复用已授权的 MCP 工具或自动审批均不能代替本人点击。

已绑定的发信预设通过原有 TLS 端点执行 EHLO，查询 [SMTP SIZE](https://www.rfc-editor.org/rfc/rfc1870.html)。查询不登录，按连接缓存五分钟。按 57 字节源文件对应 78 字节编码行（含换行），预留 4 KiB，向下取整至 MiB。完整 MIME 在提交前再核对一次。复旦云邮箱还受[学校普通附件额度](https://xxb.fudan.edu.cn/cjwt/list.htm)限制，最多 50 MiB。其他预设缺少有效公告时暂用 25 MiB，组装程序的内存保护上限为 200 MiB。超大附件服务不在插件上传范围内。

桌面端实测拖拽时，先打开某一封邮件，把两份合成文件从访达拖到附件框，至少一份超过 96 KiB。检查文件名、大小、翻页隔离、移除和恢复，再检查超时后重新生成的附件。若宿主截留拖拽事件，记录实际表现并验证点击选择。先取消核对零投递，再由本人决定是否实发。

卡片只读取真实拖放事件中的文件。每块最多 96 KiB，经组件专用的 `review_interaction` 传给本机。服务端校验文件名、分块长度与顺序，用随机名称创建权限为 0600 的临时文件，在写入前解除目录链接。完成后才登记本页引用。发送前复核长度、内容摘要、附件总量和群发隐私。取消、审阅彻底结束或进程退出后释放文件。拖放不提供原始目录，无法用源路径识别敏感目录。程序阻止已知的账号配置和索引文件名，用户仍需核对文件内容。

每次提交绑定当前邮件编号、编辑内容和附件选择，地址、引用及线程头来自冻结快照。提交一封后，只有明确的回执才允许继续，已决定的编号不再接受操作。私有句柄只在界面元数据中下发，公开进度和回执不包含句柄。发送有效期为五分钟，之后十分钟内可以手动恢复。满十五分钟时，原请求自动取消，卡片只保留在原连接内重新生成的能力。重新生成前核验账号、名单、停止标记和旧回执，为未提交且由本卡片超时取消的邮件分配新编号。已提交项、主动取消、未知回执或内容失效均不可恢复。原始收件人保密检查仍覆盖整批。恢复和重新生成均需本人操作，之后必须另行点击发送。

恢复所需的快照和私有句柄仅在当前进程保留，最长 24 小时。每个会话最多保留 16 张卡片，满额优先淘汰已失效的快照。失去连接或核验失败时，先按审阅编号查询回执。卡片只精简已识别的结果行，原始编号、数量和诊断信息保留在“完整回执”和 `delivery_status` 中。草稿和早期回执可以继续查询。历史 pending 文件和互发授权文件不能重新赋予投递权限。

多地址新信和转发默认分别投递。普通可见多人地址须明确选择 `delivery=shared`。也可用 `recipient_file` 指定本机 UTF-8 文本并传空 To 数组，逐行核对后发送。逐人正文可用与 To 顺序一致的 `individual_bodies`。每批最多 100 个不同地址，同时沿用账号每日限额。逐封间隔至少 6.1 秒。用 `delivery_status` 查询审阅编号，用 `stop_delivery` 停止后续投递。进程中断后只查回执，未明确拒收的项目不自动重发。

回复会使用 Reply-To 和线程头，保留可见对话，默认不带原附件。普通转发使用本人地址，原信中的 Bcc 不进入转发头。普通纯文本引用会省略外部图片和样式，能定位的内嵌图片保留在对应段落，其他支持的图片放到引用末尾。带原始头的 .eml 会保留更多原始信息，也可能暴露路由或隐私字段，普通转发不会自动生成这种文件。名单检查仅能发现可直接识别的地址，须本人检查图片、压缩包和文档中的信息。

### 复旦网页版引用

复旦云邮箱的回复与转发采用网页版的 Original 引用区。回复在上方编辑新正文，转发在引用前填写说明。正文和历史随同一版邮件生成 HTML 与纯文本。原文日期按北京时间显示。保留常用段落、表格、内嵌图片位置及可识别的签名排版。仅允许签名中三个固定的 QQ 邮箱静态图标地址，不加载远程资源来分析原信。脚本、隐藏像素、自定义样式表和其他外部图片不会随引用重发。多人地址和密送信息需要隐藏时，历史排版可能简化。

在本机复旦 IMAP 账号配置中可用 `displayName` 设置主地址显示名。重启该客户端后查看卡片的发件人一栏，核实姓名与地址。邮箱登录名、投递地址和别名不随显示名改变。要复用网页版发过的简单回复，明确指定原信和对应的已发送记录。工具 `reply_email` 接受同一父邮件的 `message_id`、已发送副本的 `reuse_reply_id` 和空 `body`，只允许同一个收件人，仍需本人在卡片里核对后点击发送。

网页版「已发送」顶部的收件人姓名由网页显示。实测投递文件的 To 已包含中文名，网页仍可能显示账号。IMAP 返回的姓名也可能与网页不同。核对时请分开检查卡片、投递文件、归档界面和收件端。

维护者需要核对邮件源代码时，可将单个本账号邮件标识通过标准输入提供给 `mailaster html-source 账号别名 /私有目录/新文件.txt`。输出仅包含解码后的 HTML 部件。目录须为本人独占且使用实际路径。按不可信文本处理，避免在浏览器直接执行。完成核对后清除本机临时副本。

草稿修改中断后，如果草稿箱里同时出现旧版和新版，可在本机运行 `mailaster draft-check 别名 旧草稿ID 新草稿ID` 只读比较两版的来源和版本关系。两份都在时，请先核对要保留的版本。已经在「已发送」文件夹看到副本、但本机归档仍待核对时，可运行 `mailaster repair 请求编号 verify-archive`。这条命令只查询已发送副本并更新本机回执。

`status 编号` 分别显示 SMTP 结果、已发送归档和草稿清理状态。单次群发中的每份邮件都有自己的请求编号。若 SMTP 已接受且归档显示 pending，等服务商完成存档后，逐封使用对应编号执行 `archive-check` 和 `repair 编号 verify-archive`。核对时使用原插件的账号目录。不要为消除待核对提示重新发信。出现部分拒收时核对实际收件人。回执未知时，从收件端查找对应邮件。

`mailaster archive-check 请求编号` 可只读检查当前绑定的已发送夹，显示原始邮件头的匹配数、扫描进度和结果。要核对某一份副本，可将该邮件的 MailAster 标识从标准输入交给 `mailaster archive-check 请求编号 --candidate-stdin`。输出会分别说明完整邮件头、服务器按字段返回的邮件头和 IMAP 信封是否与原件相符。需要更新原回执时，再运行 `mailaster repair 请求编号 verify-archive`。

QQ、复旦和网易 163 预设默认由服务器保存「已发送」副本，MailAster 在投递后查询该副本。其他 IMAP 账号默认查重后追加副本。本机账号元数据的 `sentArchive` 可设为 `"server"` 或 `"append"`，该选择在新投递回执建立时固定。`repair 编号` 沿用该回执的归档方式，并处理待清理的草稿。核实副本缺失后，可用 `repair 编号 archive` 单独补归档，或用 `repair 编号 cleanup` 单独清理草稿。

QQ 有时会改写邮件的 Message-ID。为核对副本，MailAster 在新发送的 QQ 邮件头写入一次性随机编号 `X-MailAster-Delivery-ID`。只有完整读取已发送文件夹并找到唯一匹配的有效副本，才按这个编号确认归档。服务器移除该编号时，仍可按完整、唯一的原 Message-ID 核验。如果原 Message-ID 也被改写，默认模式保留待核验状态。实测中，QQ 改写了邮件的 Message-ID，已发送副本保留了投递标识，原回执已核对归档。[三家邮箱的归档结果](../PLAN.md#首版本机验收)

若服务商有发件别名，可在本机账号元数据的 `selfAliases` 数组登记，回复全部时自动排除。

## 核对邮件日期和整理附件

普通读信和下载附件保留邮件原有状态。搜索和读信结果的 `Read status` 显示 `unread`（未读）、`read`（已读）或 `unknown`（未取得标志）。四种邮箱都可以按要求把指定邮件标为已读。只有 QQ、网易 163 和复旦大学云邮箱支持恢复未读。`mark_read` 只更新指定邮件，并从服务器读回标志后才报告成功。详见[各邮箱验收记录](../PLAN.md)。

查一封邮件时，可以同时核对发件人在信头填写的时间和 IMAP 记录的邮箱存入时间。按月份检索和保存附件时使用后者，并说明时区。

例如，同一个人上午交了报名表，下午补交身份证明，第二天回复第一封说「报名表第 3 项有误，请以附件为准」。前两封分别登记为两份材料，第三封关联到原报名表，两版附件都保留。可以让 Codex 先按完整发件地址归组，再看邮件回复关系、正文里指明的材料和附件内容。显示名相同或附件同名时，保留各份文件，关系不明确的列为待核对。下载后也可以在本机比较不同版本。

要按月整理，可以告诉 Codex 账号、时间范围、目标目录和分类规则。例如「用 campus-test 找 2026 年 11 月收到的发票，按收件月份整理附件。把只有领取链接的邮件单独计数。」本地日期范围可用 `2026-11-01T00:00:00+08:00` 至 `2026-12-01T00:00:00+08:00`，起点包含、终点排除。搜索按页报告已检查的范围；即使当前页为空，也要继续到 `Next cursor: none`。

普通附件下载单件上限为 500 MiB。IMAP 按 256 KiB 读取编码数据，跨块解码，写入权限为 0600 的临时文件。核对分段完整性与解码大小，完整写入后原子发布，同名重复文件按块比对。取消或传输失败会清理未提交文件，下载中断后重新下载。投递所用草稿和转发附件仍按发信额度核对。

用 `MAILASTER_TEST_LARGE=1 npm test -- --reporter=dot` 验证下载边界与并发保存，至少留出 1 GiB 可用空间。默认回归使用较小的合成数据。

默认附件目录为 `~/Downloads/mailaster`。手动注册的客户端可在 MCP 配置里将 `MAILASTER_DOWNLOAD_DIR` 设为其他绝对路径，保存后重新连接。公开安装器在安装时读取目录设置，并将账号、日志和下载目录写入插件配置。在该目录下按月份选择子目录，并使用 `read_email` 返回的 MIME 部件编号下载。工具返回实际路径、文件名、字节数和下载／已存在状态；同名的不同部件分开存放。模型能看到工具返回的发件人、主题、正文、附件清单与路径。附件字节写入本机，按金额等票面字段分类时才使用本地文件工具读取内容。

CLI 的 `tool 工具名` 从标准输入接收 JSON，与 stdio MCP 使用相同参数。例如下面的命令列出本机别名。

```sh
printf '%s\n' '{}' | "$mailaster_bin" tool list_accounts
```

## 其他客户端的本地配置

以下示例使用公开安装器的 CLI。在终端执行下面两行，得到这台 Mac 上的完整路径。在 JSON 或 YAML 里用输出替换 `/absolute/path/to/mailaster`，保留路径中的空格。三款客户端的示例依据各自官方文档编写，实机验收目前仅覆盖 macOS 上的 Codex。

```sh
mailaster_bin="$HOME/Library/Application Support/MailAster/bin/mailaster"
printf '%s\n' "$mailaster_bin"
```

**Claude Code** 在项目目录执行下列命令，此配置使用 local scope。[Claude Code 官方说明](https://code.claude.com/docs/en/mcp)

```sh
claude mcp add --transport stdio --scope local mailaster -- "$mailaster_bin"
```

**WorkBuddy** 在自定义 MCP 的本地 stdio 配置中填写下列内容。[WorkBuddy 自定义 MCP 指引](https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/MCP-Guide)

```json
{
  "mcpServers": {
    "mailaster": {
      "type": "stdio",
      "command": "/absolute/path/to/mailaster",
      "args": []
    }
  }
}
```

**DeepSeek Harness** 在目标 Cordis 配置中为官方 MCP client 添加一项。[DeepSeek Harness 官方客户端](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/mcp/mcp-client/README.md)

```yaml
- id: mcp-mailaster
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: mailaster
    transport: stdio
    command: /absolute/path/to/mailaster
    args: []
```

## 来源与许可

仓库保留 [jgalea/mailbox-mcp 的固定基线](https://github.com/jgalea/mailbox-mcp/commit/043fcd256db209e8a4d9667b7daadde6fbfb1d99)、上游历史、[LICENSE](../LICENSE) 和 [第三方许可清单](../THIRD_PARTY_NOTICES.md)。开发约定见[仓库约定](../AGENTS.md)。npm 包保持私有发布标志。
