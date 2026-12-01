# MailAster

MailAster 是面向 AI Agent 的本地多账号邮箱连接器。首版面向 macOS 上的 Codex，用同一组工具访问 QQ 邮箱、复旦大学云邮箱和网易 163 邮箱。计划提供搜索、阅读、附件下载、服务器草稿与经本人确认的发送和回复。

## 开发状态

当前为开发基线。三家邮箱的实机验收在开发计划中逐项记录。本机钥匙串接入和强制真人确认完成前，请仅使用合成数据和隔离测试邮箱。

- [SPEC.md](SPEC.md) 定义产品边界、工具行为及首版验收。
- [PLAN.md](PLAN.md) 列出阶段、检查点、验证证据和下一次会话的执行指令。
- [AGENTS.md](AGENTS.md) 说明开发、测试、隐私和 Git 约定。

## 本地构建

使用 Node.js 22 和 npm，在项目根目录执行：

```sh
npm ci --ignore-scripts
npm run build
npm test
```

源码的 MCP 入口为 `dist/server.js`，构建后用 `node dist/server.js` 启动 stdio 服务。拟用 npm 包、CLI 和本机 MCP 配置名均为 `mailaster`。当前包已设为私有发布状态，尚未发布到 npm 或 MCP Registry。

## 来源与许可

项目在独立仓库开发，保留 [jgalea/mailbox-mcp](https://github.com/jgalea/mailbox-mcp) 至 [043fcd2](https://github.com/jgalea/mailbox-mcp/commit/043fcd256db209e8a4d9667b7daadde6fbfb1d99) 的 Git 历史及上游作者的 MIT 声明。继承的变更记录可在 [CHANGELOG.md](CHANGELOG.md) 查阅。许可见 [LICENSE](LICENSE) 和 [第三方许可清单](THIRD_PARTY_NOTICES.md)。
