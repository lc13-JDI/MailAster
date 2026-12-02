# MailAster 邮箱连接器

MailAster 让你在 Codex 里查邮件、下载附件、写回复。草稿保存在邮箱里，打开网页版也能看到。默认情况下，每封信都要经过你在 Mac 上确认才会发出。

支持 QQ 个人邮箱、网易 163 和复旦大学云邮箱（`@m.fudan.edu.cn`）。当前测试版需要 **Apple 芯片的 Mac、macOS 26 或更新版本，以及已登录的 Codex 桌面版**。

## 安装

1. [下载 MailAster（ZIP）](https://github.com/lc13-JDI/MailAster/archive/refs/heads/main.zip)，解压后打开 `MailAster-main` 文件夹。
2. 双击 `install.command`，或在该文件夹的终端运行 `./install.command`。安装器会检查本机的 Node.js，缺少所需版本时自动从官网下载。终端显示“MailAster 已安装”后，就可以移走解压的文件夹。

## 绑定邮箱

1. 在访达按 **⇧⌘G**，输入 `~/Library/Application Support/MailAster` 后回车，双击 `管理邮箱.command`。
2. 选 **1 绑定邮箱**，选择服务商，给邮箱取个简称，例如 `my-mail`。终端会打开一个绑定窗口。
3. 在邮箱官网为 MailAster 生成授权码，复旦云邮箱称它为“客户端专用密码”。回到绑定窗口，填写完整邮箱地址和授权码，点 **验证并绑定**。授权码保存在 Mac 钥匙串里。[QQ、163 和复旦云邮箱的操作步骤](https://github.com/lc13-JDI/MailAster/blob/main/docs/mailbox-authorization.md)
4. 重新打开 Codex，在“插件”里搜索 **MailAster**。开一个新聊天，输入“列出 MailAster 已绑定的邮箱”。看到刚取的简称就表示绑定成功。

## 查信和下载附件

第一次用，可以从网页版给自己寄一封主题为“MailAster 测试”的邮件，附上一个小文件。收到后，在 Codex 里输入下面这句话，把 `my-mail` 换成你自己的邮箱简称。

> 在 my-mail 的收件箱里找主题为“MailAster 测试”的邮件，告诉我收件日期，把附件下载到 Mac，给我文件路径。

在访达打开返回的文件，就能核对附件内容。平时也可以一次整理多封邮件。

> 帮我找 my-mail 近 30 天收到的发票邮件。按北京时间的收件月份建文件夹，把附件分别存进去。只有领取链接的邮件单独列出。

附件默认保存在 `~/Downloads/mailaster`。查看邮件或下载附件会保留原来的已读状态。需要改动时，可以接着说“把刚才那封标为已读”或“恢复未读”。

## 修改草稿和确认发送

想先给自己写一封，可以把下面的 `me@example.com` 换成自己的邮箱地址。

> 用 my-mail 写一封给 me@example.com 的草稿，主题是“材料提交”，正文写“我会在周三提交材料”。先存到草稿箱。

> 把刚才草稿里的“周三”改成“周四”。读回改好的正文，把这版提交给我确认。

要寄出这封信，打开 `管理邮箱.command`，选 **5 确认或取消发送**，输入 Codex 给出的编号，再选 **1 打开独立确认窗口**。核对发件账号、收件人、正文和附件后，点 **确认这封邮件** 并按 macOS 提示验证身份。点 **取消** 会结束本次请求，草稿仍在邮箱里。

如果终端显示 `SMTP unknown`，表示发信回执未知。先核对收件方是否收到。要查投递记录，可在菜单 **5** 输入原编号。

## 隐私与账号管理

查信时，Codex 使用的模型可以看到返回的邮箱地址、主题、日期、正文、附件名和本地路径。如果请 Codex 阅读附件，模型也能看到读出的内容。邮箱登录密码、短信验证码和授权码都不要粘贴到聊天里。

要换授权码或解除绑定，分别用 `管理邮箱.command` 的 **3 更换授权码** 或 **4 解除绑定**。卸载程序会保留本机绑定。如需一并移除绑定，先解除绑定，再到邮箱官网撤销授权码，最后双击安装目录里的 `卸载 MailAster.command`。

## 常见问题

| 遇到的情况 | 处理方法 |
| --- | --- |
| macOS 提示无法验证开发者 | 先核对下载来源，再按 [Apple 的说明](https://support.apple.com/zh-cn/102445)打开。 |
| 安装器提示芯片、系统或 Node.js 版本不符 | 在苹果菜单的“关于本机”查看芯片和系统版本。若已满足要求，确认能访问 [Node.js 官方下载目录](https://nodejs.org/dist/v22.23.1/)，再运行安装器。本版使用官方 arm64 Node.js 22.23.1。 |
| Codex 里找不到 MailAster | 确认安装器已显示“MailAster 已安装”，退出并重新打开 Codex，再到“插件”中搜索。 |
| 能调用 MailAster，但账号列表为空 | 打开 `管理邮箱.command`，选 **6 列出已绑定邮箱**。如果这里也是空的，选 **1** 绑定自己的邮箱。 |
| 绑定失败或换码后无法连接 | 检查完整邮箱地址和官网的 IMAP/SMTP 设置。首次绑定失败，从菜单 **1** 重试。已有绑定可用菜单 **3** 换码，再选 **2 检查连接**。收信和发信两项认证都应显示 `ok`，检查时不会寄出邮件。 |

其他客户端的配置示例、源码构建和测试命令见[维护文档](https://github.com/lc13-JDI/MailAster/blob/main/docs/maintenance.md)。公开测试版为 `0.1.0-dev.8`。[安装包 SHA-256](https://github.com/lc13-JDI/MailAster/blob/main/distribution/SHA256SUMS)

MailAster 基于 [jgalea/mailbox-mcp](https://github.com/jgalea/mailbox-mcp/commit/043fcd256db209e8a4d9667b7daadde6fbfb1d99)，采用 MIT 许可。[LICENSE](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
