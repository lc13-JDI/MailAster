# MailAster 维护与其他客户端

普通用户从[安装与首次使用](../README.md)开始。本文供源码维护者和需要手动配置本地客户端的人使用。除非另有说明，下列开发命令都在仓库根目录执行。

## 公开测试包

公开测试者取得仓库根目录的 `install.command` 与 `distribution/` 中的固定程序包。安装器可复用已核验的 Node，或从 Node.js 官方下载指定运行时，然后将程序和 Codex 插件集成保存在当前用户目录。测试者无需签名密钥。从仓库根目录执行下面的命令，可核对安装包的 SHA-256。

```sh
(cd distribution && shasum -a 256 -c SHA256SUMS)
```

本版是 Apple 芯片、macOS 26+ 使用的 `0.1.0-dev.8`。这个文件的 SHA-256 为 `2cfbf88aaaf21c1777d249f0397324378b3d2fc486e9f8caa97ea6c585a45847`。用户安装后，CLI 位于 `~/Library/Application Support/MailAster/bin/mailaster`。手动配置其他客户端时，先把这个路径存入终端变量。

```sh
mailaster_bin="$HOME/Library/Application Support/MailAster/bin/mailaster"
```

[公开包](../distribution/mailaster-0.1.0-dev.8.tgz) · [校验清单](../distribution/SHA256SUMS) · [源码与安装器](../install.command)

## 从源码制作开发包

此本地包适用于 macOS arm64，使用官方签名版 Node.js 22.23.1 和 npm 10。启动器会校验 Node 的代码签名与构建版本；使用其它 Node 版本时请从源码重建。源码构建还需 Xcode Command Line Tools；协议测试另用 Python 3 和 openssl。仓库根目录执行以下命令，可重建和检验固定版本包。

```sh
npm ci --ignore-scripts
npm run build
npm test
npm run pack:local
npm run verify:install -- --offline
```

上述命令生成开发测试包。要在这台 Mac 长期使用已经绑定的邮箱，维护者首次在仓库运行下面的命令，制作本机固定启动器和安装包。首次打包会创建专用的不可导出签名密钥，保存在本机钥匙串。以后的功能版本用同一把密钥签署；维护者在终端核对当次构建的摘要并通过系统验证。固定启动器内含发布公钥，安装包另带 worker 的签名。首次制作中断后可重跑；若钥匙串已经创建了签名密钥，请在自己的终端用 `sign` 接续。相同版本、相同 worker 已经打包时会核验并复用原包。

```sh
node scripts/build-local-release.mjs enroll    # 首次制作
# 以后更新功能并提升版本号后，在终端执行
node scripts/build-local-release.mjs sign
```

安装到当前用户的固定前缀。每次功能升级沿用同一前缀、同一个账号目录和首次登记的启动器。默认账号目录为 `~/.mailaster`；已使用 `MAILASTER_CONFIG_DIR` 的安装继续填写原值。

```sh
install_dir="$HOME/.local/mailaster"
release_version=$(node -p 'require("./package.json").version')
npm install --offline --global --prefix "$install_dir" --ignore-scripts --no-audit --no-fund "$PWD/artifacts/local-publisher/mailaster-$release_version.tgz"
mailaster_bin="$install_dir/bin/mailaster"
"$mailaster_bin" --help
# 第一次注册时使用。升级沿用已有注册及原有账号目录。
codex mcp add mailaster --env "MAILASTER_NODE=$(command -v node)" --env "MAILASTER_CONFIG_DIR=${MAILASTER_CONFIG_DIR:-$HOME/.mailaster}" -- "$mailaster_bin"
```

开启新的 Codex 聊天，用「列出 MailAster 已绑定的账号」验证连接。配置使用安装产物的可执行文件。给图形客户端填路径时，先运行 `printf '%s\n' "$mailaster_bin"` 取得绝对路径；若图形客户端无法在 PATH 找到该版 Node，可将环境变量 `MAILASTER_NODE` 设为 `command -v node` 打印的绝对路径。[Codex 的 stdio 配置](https://developers.openai.com/codex/mcp/)

### 在独立目录验收三家邮箱

在仓库根目录运行 `bash scripts/setup-acceptance-macos.sh`，默认使用本机发布者刚制作的固定版本包。也可显式指定受支持的固定签名包路径；普通逐版本临时签名包通过 `npm run verify:install -- --offline` 做隔离开发测试。验收程序按版本安装；首次验收使用 `~/.mailaster-acceptance/accounts/` 保存账号。已有绑定的验收环境可运行 `bash scripts/setup-acceptance-macos.sh --existing-config /原账号目录 /固定安装包.tgz`，沿用三个别名、钥匙串引用和投递回执。脚本优先采用显式指定的目录，自动查找遇到多套历史绑定时会请你选定原目录。

维护者要在独立 macOS 用户下验收，可以把脚本和对应的本地 `.tgz` 复制到同一目录，再从该目录运行 `bash setup-acceptance-macos.sh ./包文件名.tgz`。账号使用当前登录用户的钥匙串，须在该用户会话中核验。日常用户也可运行同一脚本做并行验收。

## 账号与本机确认

在自己的终端执行下列命令。三个别名可自选；同一服务商可以绑定多个账号。QQ 与 163 使用客户端授权码，复旦云邮箱使用客户端专用密码，地址须为 `@m.fudan.edu.cn`。在弹出的本机窗口填写，IMAP 与 SMTP 分别通过认证后保存到 macOS 钥匙串。SMTP 认证检查只登录。

```sh
"$mailaster_bin" account add qq-test qq
"$mailaster_bin" account add campus-test fudan
"$mailaster_bin" account add netease-test 163
"$mailaster_bin" account check campus-test
"$mailaster_bin" account reauth campus-test
```

换码时沿用别名，验证成功后切换凭据。旧版 IMAP 配置可用 `account reauth 别名 预设` 重新绑定；原有加密文件由本人决定何时删除。账号元数据、待审请求和投递状态默认位于 `~/.mailaster`。解除绑定用 `account remove 别名`；卸载 npm 包仅移除程序。服务商端撤销授权码需到该邮箱的安全设置完成。

从旧开发签名首次迁到固定启动器时，在自己的终端对原别名执行 `"$mailaster_bin" account authorize-upgrade 别名`。如 macOS 提示，选择「始终允许」，再用 `"$mailaster_bin" account authorize-upgrade 别名 --check-only` 静默确认。原邮箱授权码和投递回执都沿用。后台读信始终关闭钥匙串弹窗。以后更新经过同一发布者签署的邮件逻辑时，启动器的字节与钥匙串身份保持一致。若更换原生启动器、固定的 Node 运行时或本机发布者身份，需要重新认可新的程序身份。维护者的公钥、固定启动器和签名工具保存在 `~/.local/share/mailaster-publisher/`。

在 Codex 中说「用 campus-test 给我指定的测试收件人建草稿」，核对并要求修改。发送请求返回待确认编号。在自己的终端运行 `"$mailaster_bin" approve 编号`，逐项核对 From、To、Cc、Bcc、主题、最终正文与附件，然后通过系统身份验证。窗口取消或运行 `reject 编号` 即结束这次请求；想再次发同一草稿须重新申请编号。

若希望自己的 QQ、复旦和 163 三个绑定主地址之间直接互发，可以在本机启用这组账号。下面的别名换成自己已绑定的三个别名。

```sh
"$mailaster_bin" internal-sending enable qq-test campus-test netease-test
```

Codex 会先固定新信、回复或已存草稿的最终版本，再用 `submit_internal` 提交同一请求编号。发件人和所有 To、Cc、Bcc 收件人都须属于选定的三个主地址。包含其他地址的请求仍需本人核对。SMTP 最终回执未知时查原编号及收件箱。需要关闭三账号互发时运行 `"$mailaster_bin" internal-sending disable`。

也可以说「给这封邮件起草回复，先保存」。MailAster 会按原信的 Reply-To 准备收件人，把回复存入服务器草稿箱。之后可以继续改正文或附件，选定最终版再申请发送。

草稿修改中断后，如果草稿箱里同时出现旧版和新版，可在本机运行 `mailaster draft-check 别名 旧草稿ID 新草稿ID` 只读比较两版的来源和版本关系。两份都在时，请先核对要保留的版本。已经在「已发送」文件夹看到副本、但本机归档仍待核对时，可运行 `mailaster repair 请求编号 verify-archive`。这条命令只查询已发送副本并更新本机回执。

`status 编号` 分别显示 SMTP 结果、已发送归档和草稿清理状态。出现部分拒收时核对实际收件人。回执未知时，从收件端查找对应邮件。

从 dev.7 起，`mailaster archive-check 请求编号` 可只读检查当前绑定的已发送夹，显示原始邮件头的匹配数、扫描进度和结果。要核对某一份副本，可将该邮件的 MailAster 标识从标准输入交给 `mailaster archive-check 请求编号 --candidate-stdin`。输出会分别说明完整邮件头、服务器按字段返回的邮件头和 IMAP 信封是否与原件相符。需要更新原回执时，再运行 `mailaster repair 请求编号 verify-archive`。

QQ、复旦和网易 163 预设默认由服务器保存「已发送」副本，MailAster 在投递后查询该副本。其他 IMAP 账号默认查重后追加副本。本机账号元数据的 `sentArchive` 可设为 `"server"` 或 `"append"`，该选择在新投递回执建立时固定。`repair 编号` 沿用该回执的归档方式，并处理待清理的草稿。核实副本缺失后，可用 `repair 编号 archive` 单独补归档，或用 `repair 编号 cleanup` 单独清理草稿。

QQ 有时会改写邮件的 Message-ID。为核对副本，MailAster 在新发送的 QQ 邮件头写入一次性随机编号 `X-MailAster-Delivery-ID`。只有完整读取已发送文件夹并找到唯一匹配的有效副本，才按这个编号确认归档。服务器移除该编号时，仍可按完整、唯一的原 Message-ID 核验。如果原 Message-ID 也被改写，默认模式保留待核验状态。三家实测结果和 QQ 原信邮件头的核验记录见[首版验收记录](../PLAN.md)。

若服务商有发件别名，可在本机账号元数据的 `selfAliases` 数组登记，回复全部时自动排除。

## 核对邮件日期和整理附件

普通读信和下载附件保留邮件的原有已读状态。搜索和读信结果显示 `Read status`，其中 `unread` 表示未读，`read` 表示已读，`unknown` 表示未取得该标志。要改一封信，可告诉 Codex「把这封标为已读」或「把这封恢复未读」。`mark_read` 只更新这封信，并从服务器读回标志后才报告成功。各邮箱实测见[首版验收记录](../PLAN.md)。

查一封邮件时，可以同时核对发件人在信头填写的时间和 IMAP 记录的邮箱存入时间。按月份检索和保存附件时使用后者，并说明时区。

例如，同一个人上午交了报名表，下午补交身份证明，第二天回复第一封说「报名表第 3 项有误，请以附件为准」。前两封分别登记为两份材料，第三封关联到原报名表，两版附件都保留。可以让 Codex 先按完整发件地址归组，再看邮件回复关系、正文里指明的材料和附件内容。显示名相同或附件同名时，保留各份文件，关系不明确的列为待核对。下载后也可以在本机比较不同版本。

要按月整理，可以告诉 Codex 账号、时间范围、目标目录和分类规则。例如「用 campus-test 找 2026 年 11 月收到的发票，按收件月份整理附件。把只有领取链接的邮件单独计数。」本地日期范围可用 `2026-11-01T00:00:00+08:00` 至 `2026-12-01T00:00:00+08:00`，起点包含、终点排除。搜索按页报告已检查的范围；即使当前页为空，也要继续到 `Next cursor: none`。

默认附件目录为 `~/Downloads/mailaster`。要指定其他根目录，将 `MAILASTER_DOWNLOAD_DIR` 设为用户选择的绝对路径，客户端重新启动该 MCP 后生效。在该目录下按月份选择子目录，并使用 `read_email` 返回的 MIME 部件编号下载。工具返回实际路径、文件名、字节数和下载／已存在状态；同名的不同部件分开存放。模型能看到工具返回的发件人、主题、正文、附件清单与路径。附件字节写入本机，按金额等票面字段分类时才使用本地文件工具读取内容。

CLI 的 `tool 工具名` 从标准输入接收 JSON，与 stdio MCP 使用相同参数。例如下面的命令列出本机别名。

```sh
printf '%s\n' '{}' | "$mailaster_bin" tool list_accounts
```

## 其他客户端的本地配置

以下示例均使用同一个 macOS 安装产物。将 `/absolute/path/to/mailaster` 替换为上文打印的路径。三个配置示例已对照各客户端说明。已实机验收的平台是 macOS 上的 Codex，下面三款客户端尚待分别实机验证。

在自己的终端运行 `node tests/integration/manual-approval.mjs` 可以验证系统确认窗口，第一次取消，第二次核对并批准。脚本会检查收件及附件，并清理隔离邮箱。要在已登录的 Codex CLI 中测试同一人分次交材料和补交修订，运行 `node tests/integration/codex-submission-versions.mjs`。按月整理发票的合成示例可用 `node tests/integration/codex-invoices.mjs` 复跑。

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
