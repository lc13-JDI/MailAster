# MailAster 开发与验收记录

当前分发版为 **0.1.0-dev.13**。验收编号见 [SPEC.md](SPEC.md)，各版本功能变化见 [CHANGELOG.md](CHANGELOG.md)。[PR #1](https://github.com/lc13-JDI/MailAster/pull/1) 和 [PR #2](https://github.com/lc13-JDI/MailAster/pull/2) 均已合入 `main`。

## 当前检查点

### dev.17 源码 · [#7 下载](https://github.com/lc13-JDI/MailAster/issues/7) · [#11 发信额度](https://github.com/lc13-JDI/MailAster/issues/11) · [PR #10](https://github.com/lc13-JDI/MailAster/pull/10)

- [x] **S3**　四种预设的普通附件改用流式下载。合成 Base64 数据在 96 MiB 的 V8 老生代上限下生成 500 MiB 文件，逐字节摘要一致。多 1 字节时拒绝，临时目录无残留。覆盖跨块解码、截断、取消、重复文件、同名冲突与已读标记。未从真实邮箱下载 500 MiB 邮件。
- [x] **S5、S5a、S6**　只读查询发信预设的 SMTP SIZE。复旦云和 QQ 返回 70 MiB 的整封限制，本次普通附件额度分别为 50 和 51 MiB。163 未返回大小，按暂用的 25 MiB 显示。两种上限的合成 MIME 均在整封限制内，超限不会提交。未对外发送大附件。仅收信预设权限不变。
- [x] **构建与回归**　macOS arm64、Node 22.23.1，执行 `npm ci --ignore-scripts --offline --no-audit --no-fund`、`npm run build`、`MAILASTER_TEST_LARGE=1 npm test -- --reporter=dot`。70 个文件、906 项通过。回环测试使用本机隔离 IMAP/SMTP 服务。
- [x] **S8**　`node scripts/pack-local.mjs` 独立构建的 worker 摘要与 `node scripts/build-local-release.mjs reuse` 的输出一致。通过 `node scripts/verify-local-install.mjs --codex` 的隔离升级、16 个工具、重连与卸载保留账号元数据。公开安装包仍为 dev.13。发布者签名用于本机升级，公开发行单独处理。

### dev.16 测试版 · [#9 分页审阅](https://github.com/lc13-JDI/MailAster/issues/9) · [PR #10](https://github.com/lc13-JDI/MailAster/pull/10)

- [x] **S5、S5a、S6**　支持将多个文件拖入当前邮件。离线浏览器在 760 像素浅色和 328 像素深色窗口验证拖入、分块接收、翻页、移除与恢复。回环 IMAP/SMTP 逐字节核对第二封的两个附件，第一封无附件。覆盖无效文件、传输中断、跨页引用、超时恢复及取消释放。
- [x] **构建与回归**　macOS arm64、Node 22.23.1，执行 `npm ci --ignore-scripts --offline --no-audit --no-fund`、`npm run build`、`npm test -- --reporter=dot`，68 个文件、882 项通过。
- [x] **S8 隔离安装**　`node scripts/pack-local.mjs` 独立打包与发布构建的 worker 摘要一致。`node scripts/verify-local-install.mjs --codex` 验证从 dev.13 升级至 dev.16、16 个工具、重连和卸载保留元数据。
- [x] **桌面验收**　本人签名后复用签名成功，隔离升级与两次绑定核对通过。Codex 实机审阅三封，回执显示第二封获服务器接受，其他两封已取消。已恢复项目原配置并核对日常插件和四个绑定。超时恢复和系统选件的所有分支未逐一实机核实。

### dev.15 测试版

- [x] **S5、S5a、S6**　复现 dev.14 超过 15 分钟只剩灰色按钮。新增超时说明、恢复审阅、重新生成未提交项和可展开的简短回执。验证编辑及已选附件保留、已提交页排除、旧编号不可用、并发点击仅创建一批、主动取消或回执异常不得恢复。
- [x] **构建与回归**　macOS arm64、Node 22.23.1，执行 `npm ci --ignore-scripts --offline --no-audit --no-fund`、`npm run build`、`npm test -- --reporter=dot`，67 个文件、856 项通过。离线浏览器模拟宿主在 760 像素浅色和 328 像素深色窗口验证超时、文案保留、回执折叠。仅使用合成数据。
- [x] **S8 隔离安装**　`scripts/verify-local-install.mjs --codex` 从 dev.13 升级至 dev.15 开发包，16 个工具、重连、卸载保留元数据均通过。独立打包与发布构建的 worker 摘要一致。
- [x] **验收安排**　此版未单独签署，超时和回执改动随 dev.16 一起验收。

### dev.14 测试版

- [x] **构建和回归**　在 macOS arm64、Node 22.23.1、npm 10.9.8 上使用 `npm ci --ignore-scripts --offline --no-audit --no-fund`、`npm run build`、`npm test -- --reporter=dot`，67 个文件、838 项通过。协议测试使用本机回环端口。
- [x] **S5、S5a、S6**　已用合成数据验证两封相同邮件单独编辑，三封不同邮件先发第二封再发剩余，替换、移除及添加附件，36 人和 100 人逐一收件。覆盖过期后重新核验、取消、断线、重复操作、附件变化、停发和未知回执。离线浏览器模拟了组件通信、翻页、统一编辑、深色模式和 328 像素窄窗口。系统选件脚本通过编译。
- [x] **S8 隔离安装**　`npm run pack:local` 的临时开发包与 `node scripts/build-local-release.mjs reuse` 生成的 worker 摘要一致。`node scripts/verify-local-install.mjs --codex <开发包> --previous distribution/mailaster-0.1.0-dev.13.tgz` 在独立 Codex 配置中验证升级、16 个工具、重连、卸载保留账号元数据及移除临时注册。
- [x] **签名候选包**　本人签名后 `node scripts/build-local-release.mjs reuse` 通过，worker 与独立重建一致，启动器与 dev.13 相同。`scripts/verify-local-install.mjs --codex` 用签名包复核隔离升级、16 个工具、重连和卸载。`--bound` 在两次独立连接中匹配全部四个原绑定，临时注册已移除。
- [x] **桌面实测**　Codex 连接签名包后，一批三封超时取消，零投递。另一批三封独立新信均由发信服务器接受。首次确认一封已归档，随后用 `archive-check` 只读复查，其余两封在已发送文件夹中各有一份匹配副本。实际收件与系统附件选择器未单独核实。已恢复原项目配置，新连接仅加载日常版 dev.13。

### dev.13 分发版

以下结果来自 dev.13 发布验收。测试平台为 Apple 芯片 Mac、Node.js 22.23.1 和 npm 10。

- [x] **构建与测试**　按锁文件执行 `npm ci --ignore-scripts --offline --no-audit --no-fund`、`npm run build`。排除嵌套检出和全局附件目录对测试的影响后，`npm test -- --reporter=dot` 通过 67 个文件、819 项测试。
- [x] **S1–S3 收信**　复旦大学电子邮箱使用独立预设 `fudan-mail`。在实机验证了钥匙串重连、文件夹和分页检索、读取、下载及完整性检查。查读和下载保留原有已读状态。按要求标记单封已读后重连复核，只有目标邮件改变。SMTP 为 `disabled`，不支持恢复未读或发信。
- [x] **S8 签名与安装**　隔离重建的 worker 与候选版逐字节一致。本人签名后 `node scripts/build-local-release.mjs reuse` 通过。第二代启动器支持四种绑定。分发包摘要见[校验清单](distribution/SHA256SUMS)。
- [x] **S8 升级**　用 `scripts/verify-local-install.mjs` 和 `scripts/verify-codex-plugin.mjs` 验证 dev.12 升至 dev.13、独立安装、重连及卸载保留配置。用同一包执行 `install.command` 后，22 份安装记录匹配，原绑定和回执保留。项目内外各一个新会话均只加载一个 dev.13 服务、16 个工具。
- [x] **S8 日常插件**　通过 `list_accounts`、`check_account` 和 `list_labels` 核验新增的收信预设。普通附件单件上限仍为 25 MiB。曾在隔离构建中验证 50 MiB 上限，未随日常版发布。

## 开发流程核验

- [x] **文档与模板**　从暂存快照执行上述离线安装、构建及全量测试，67 个文件、819 项通过。两个 Issue 表单通过 YAML 解析和必填字段检查，PR 模板区分引用与关闭。37 个本地链接（含 11 个页内定位）和分发包摘要通过核对。下方五条 Issue 的正文、标签和开放状态已读回。未操作真实邮箱。

## 待核实

以下是 dev.13 验收留下的事项。最新进度和验收条件见 [GitHub Issues](https://github.com/lc13-JDI/MailAster/issues)，接手方式见 [开发流程](AGENTS.md#从自然语言需求到交付)。

- [#3](https://github.com/lc13-JDI/MailAster/issues/3)　S1、S8 复核升级后已有绑定的钥匙串静默访问。
- [#4](https://github.com/lc13-JDI/MailAster/issues/4)　S5、S6 核对复旦云邮箱网页版归档的收件人显示名及收件端结果。
- [#5](https://github.com/lc13-JDI/MailAster/issues/5)　恢复云端检查，单独核实 Linux 测试结果。
- [#6](https://github.com/lc13-JDI/MailAster/issues/6)　S8 在第二台受支持的 Mac 上验证首次安装和绑定。其他客户端仅提供配置示例，Windows 和 Intel Mac 未做实机验收。

## 历史验收摘要

下列结果只对应当时的版本。完整命令、故障排查和历次安装记录见[整理前的验收记录](https://github.com/lc13-JDI/MailAster/blob/d30fc11192b1c801aea90bad11f203b6977b284c/PLAN.md)。

### 复旦云邮箱网页版格式对照

- [x] **dev.12 · S5–S6**　对照网页回复、转发草稿和多层历史。实投回复的正文和引用区域与对齐后的网页截图一致。按 Message-ID 确认唯一归档，HTML 与预检一致。通过 `archive-check` 和 `repair <id> verify-archive` 核验现有副本，无补发。收件人显示问题见上方待核实项。
- [x] **dev.12 · S8**　干净目录重建通过 66 个文件、814 项测试。升级保留原账号配置和 17 份回执，三家静默授权和收发登录均通过。

### 聊天审阅与群发

- [x] **dev.9 · S5、S5a、S6**　复旦云邮箱整批取消后零投递。本人在卡片编辑后逐人转发三份通知，逐份验证唯一收件人、附件和已发送归档。三位收件人反馈正文和附件正确。单人回复验证了 SMTP 接受、引用、线程头和唯一归档。
- [x] **dev.9 · S5a、S8**　隔离 IMAP/SMTP 覆盖 36 人逐封投递、重放、篡改、部分失败、未知回执和停发。本机 65 个文件、801 项测试通过。日常插件的 QQ 新信由本人取消，零投递。该轮 QQ 和 163 未实投。

### 首版本机验收

- [x] **dev.8 · S1–S7**　QQ、复旦大学云邮箱和网易 163 实测登录、检索、保留已读状态、附件下载、草稿修改、投递及收件端读回。QQ 改写 Message-ID 后，依据归档标识核实副本。邮件日期、同名附件及修订材料整理使用合成样例。此版的独立审批和免审机制已在 dev.9 移除。

### 从公开首页下载后的验收

- [x] **dev.8 · S8**　从 GitHub 下载源码 ZIP，核对文件清单、执行权限和程序包摘要。隔离安装后移走下载目录，两个新聊天仍能连接。验证卸载保留账号、中断恢复和文件冲突保护。该阶段最终回归通过 57 个文件、747 项测试。
