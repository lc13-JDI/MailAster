# MailAster 第三方许可清单

本项目继承 Jean Galea 的 mailbox-mcp 源代码，基线为 `043fcd256db209e8a4d9667b7daadde6fbfb1d99`。根目录 [LICENSE](LICENSE) 完整保留上游版权和 MIT 许可；分发本项目源码或其实质部分时应随附该文件。[上游原件](https://github.com/jgalea/mailbox-mcp/blob/043fcd256db209e8a4d9667b7daadde6fbfb1d99/LICENSE)

## 安装包内的第三方组件

macOS 程序包包含原生启动器和邮件处理程序（worker）。包内的 `dist/mailaster-worker-notices.txt` 按实际编入的组件列出版权与许可，也收录了 Punycode、Base64、Unicode 和 WHATWG 编码表的声明。公开安装器单独复制或下载官方 Node.js 运行时，并在安装目录的 `runtime/LICENSE` 保留其许可。Apple 系统框架由 macOS 提供。

源码仓库以 `package-lock.json` 锁定依赖。程序包的 `package.json` 记录源锁文件的 SHA-256，`npm-shrinkwrap.json` 记录安装所需的 npm 依赖。下表列出源码的运行依赖，实际编入 worker 的组件以包内声明为准。邮件附件解码使用 libqp 2.1.1，邮件引用标识解码使用 libmime 5.3.8，两者均采用 MIT 许可。

- MCP SDK 与 ImapFlow 使用 MIT。Nodemailer 使用 MIT-0。上游源码使用的 Google APIs 采用 Apache-2.0，分发修改版时标注变更并保留适用的通知。Google APIs 未编入首个公开测试版的 worker。[SDK 许可](https://github.com/modelcontextprotocol/typescript-sdk/blob/v1.29.0/LICENSE) · [ImapFlow 许可](https://github.com/postalsys/imapflow/blob/v1.3.2/LICENSE.txt) · [Nodemailer 许可](https://github.com/nodemailer/nodemailer/blob/v8.0.5/LICENSE) · [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0)
- MailAster 对 `@zone-eu/mailsplit` 5.4.9 采用其 MIT 许可。BSD 三条款包含禁止使用原作者名义背书的条件，ISC、MIT、BSD 均按各包要求随附声明。tr46 0.0.3 的 npm 元数据标注 MIT，包根目录没有独立的 LICENSE 文件。tr46 未编入首个公开测试版的 worker。[mailsplit 的 MIT 原文](https://github.com/zone-eu/mailsplit/blob/v5.4.9/LICENSE.MIT) · [url-template 许可](https://github.com/bramstein/url-template/blob/v2.0.8/LICENSE) · [tr46 元数据](https://registry.npmjs.org/tr46/0.0.3)

## 锁定的运行依赖

| npm 包 | 版本 | 许可 |
|---|---|---|
| [@hono/node-server](https://registry.npmjs.org/@hono/node-server/1.19.14) | 1.19.14 | MIT |
| [@modelcontextprotocol/sdk](https://registry.npmjs.org/@modelcontextprotocol/sdk/1.29.0) | 1.29.0 | MIT |
| [@pinojs/redact](https://registry.npmjs.org/@pinojs/redact/0.4.0) | 0.4.0 | MIT |
| [@zone-eu/mailsplit](https://registry.npmjs.org/@zone-eu/mailsplit/5.4.9) | 5.4.9 | MIT（选择双许可中的 MIT） |
| [accepts](https://registry.npmjs.org/accepts/2.0.0) | 2.0.0 | MIT |
| [agent-base](https://registry.npmjs.org/agent-base/7.1.4) | 7.1.4 | MIT |
| [ajv](https://registry.npmjs.org/ajv/8.18.0) | 8.18.0 | MIT |
| [ajv-formats](https://registry.npmjs.org/ajv-formats/3.0.1) | 3.0.1 | MIT |
| [atomic-sleep](https://registry.npmjs.org/atomic-sleep/1.0.0) | 1.0.0 | MIT |
| [base64-js](https://registry.npmjs.org/base64-js/1.5.1) | 1.5.1 | MIT |
| [bignumber.js](https://registry.npmjs.org/bignumber.js/9.3.1) | 9.3.1 | MIT |
| [body-parser](https://registry.npmjs.org/body-parser/2.2.2) | 2.2.2 | MIT |
| [buffer-equal-constant-time](https://registry.npmjs.org/buffer-equal-constant-time/1.0.1) | 1.0.1 | BSD-3-Clause |
| [bytes](https://registry.npmjs.org/bytes/3.1.2) | 3.1.2 | MIT |
| [call-bind-apply-helpers](https://registry.npmjs.org/call-bind-apply-helpers/1.0.2) | 1.0.2 | MIT |
| [call-bound](https://registry.npmjs.org/call-bound/1.0.4) | 1.0.4 | MIT |
| [content-disposition](https://registry.npmjs.org/content-disposition/1.0.1) | 1.0.1 | MIT |
| [content-type](https://registry.npmjs.org/content-type/1.0.5) | 1.0.5 | MIT |
| [cookie](https://registry.npmjs.org/cookie/0.7.2) | 0.7.2 | MIT |
| [cookie-signature](https://registry.npmjs.org/cookie-signature/1.2.2) | 1.2.2 | MIT |
| [cors](https://registry.npmjs.org/cors/2.8.6) | 2.8.6 | MIT |
| [cross-spawn](https://registry.npmjs.org/cross-spawn/7.0.6) | 7.0.6 | MIT |
| [debug](https://registry.npmjs.org/debug/4.4.3) | 4.4.3 | MIT |
| [depd](https://registry.npmjs.org/depd/2.0.0) | 2.0.0 | MIT |
| [dunder-proto](https://registry.npmjs.org/dunder-proto/1.0.1) | 1.0.1 | MIT |
| [ecdsa-sig-formatter](https://registry.npmjs.org/ecdsa-sig-formatter/1.0.11) | 1.0.11 | Apache-2.0 |
| [ee-first](https://registry.npmjs.org/ee-first/1.1.1) | 1.1.1 | MIT |
| [encodeurl](https://registry.npmjs.org/encodeurl/2.0.0) | 2.0.0 | MIT |
| [encoding-japanese](https://registry.npmjs.org/encoding-japanese/2.2.0) | 2.2.0 | MIT |
| [entities](https://registry.npmjs.org/entities/6.0.1) | 6.0.1 | BSD-2-Clause |
| [es-define-property](https://registry.npmjs.org/es-define-property/1.0.1) | 1.0.1 | MIT |
| [es-errors](https://registry.npmjs.org/es-errors/1.3.0) | 1.3.0 | MIT |
| [es-object-atoms](https://registry.npmjs.org/es-object-atoms/1.1.1) | 1.1.1 | MIT |
| [escape-html](https://registry.npmjs.org/escape-html/1.0.3) | 1.0.3 | MIT |
| [etag](https://registry.npmjs.org/etag/1.8.1) | 1.8.1 | MIT |
| [eventsource](https://registry.npmjs.org/eventsource/3.0.7) | 3.0.7 | MIT |
| [eventsource-parser](https://registry.npmjs.org/eventsource-parser/3.0.6) | 3.0.6 | MIT |
| [express](https://registry.npmjs.org/express/5.2.1) | 5.2.1 | MIT |
| [express-rate-limit](https://registry.npmjs.org/express-rate-limit/8.3.1) | 8.3.1 | MIT |
| [extend](https://registry.npmjs.org/extend/3.0.2) | 3.0.2 | MIT |
| [fast-deep-equal](https://registry.npmjs.org/fast-deep-equal/3.1.3) | 3.1.3 | MIT |
| [fast-uri](https://registry.npmjs.org/fast-uri/3.1.0) | 3.1.0 | BSD-3-Clause |
| [finalhandler](https://registry.npmjs.org/finalhandler/2.1.1) | 2.1.1 | MIT |
| [forwarded](https://registry.npmjs.org/forwarded/0.2.0) | 0.2.0 | MIT |
| [fresh](https://registry.npmjs.org/fresh/2.0.0) | 2.0.0 | MIT |
| [function-bind](https://registry.npmjs.org/function-bind/1.1.2) | 1.1.2 | MIT |
| [gaxios](https://registry.npmjs.org/gaxios/6.7.1) | 6.7.1 | Apache-2.0 |
| [gcp-metadata](https://registry.npmjs.org/gcp-metadata/6.1.1) | 6.1.1 | Apache-2.0 |
| [get-intrinsic](https://registry.npmjs.org/get-intrinsic/1.3.0) | 1.3.0 | MIT |
| [get-proto](https://registry.npmjs.org/get-proto/1.0.1) | 1.0.1 | MIT |
| [google-auth-library](https://registry.npmjs.org/google-auth-library/9.15.1) | 9.15.1 | Apache-2.0 |
| [google-logging-utils](https://registry.npmjs.org/google-logging-utils/0.0.2) | 0.0.2 | Apache-2.0 |
| [googleapis](https://registry.npmjs.org/googleapis/140.0.1) | 140.0.1 | Apache-2.0 |
| [googleapis-common](https://registry.npmjs.org/googleapis-common/7.2.0) | 7.2.0 | Apache-2.0 |
| [gopd](https://registry.npmjs.org/gopd/1.2.0) | 1.2.0 | MIT |
| [gtoken](https://registry.npmjs.org/gtoken/7.1.0) | 7.1.0 | MIT |
| [has-symbols](https://registry.npmjs.org/has-symbols/1.1.0) | 1.1.0 | MIT |
| [hasown](https://registry.npmjs.org/hasown/2.0.2) | 2.0.2 | MIT |
| [hono](https://registry.npmjs.org/hono/4.12.14) | 4.12.14 | MIT |
| [http-errors](https://registry.npmjs.org/http-errors/2.0.1) | 2.0.1 | MIT |
| [https-proxy-agent](https://registry.npmjs.org/https-proxy-agent/7.0.6) | 7.0.6 | MIT |
| [iconv-lite](https://registry.npmjs.org/iconv-lite/0.7.2) | 0.7.2 | MIT |
| [imapflow](https://registry.npmjs.org/imapflow/1.3.2) | 1.3.2 | MIT |
| [inherits](https://registry.npmjs.org/inherits/2.0.4) | 2.0.4 | ISC |
| [ip-address](https://registry.npmjs.org/ip-address/10.1.0) | 10.1.0 | MIT |
| [ipaddr.js](https://registry.npmjs.org/ipaddr.js/1.9.1) | 1.9.1 | MIT |
| [is-promise](https://registry.npmjs.org/is-promise/4.0.0) | 4.0.0 | MIT |
| [is-stream](https://registry.npmjs.org/is-stream/2.0.1) | 2.0.1 | MIT |
| [isexe](https://registry.npmjs.org/isexe/2.0.0) | 2.0.0 | ISC |
| [jose](https://registry.npmjs.org/jose/6.2.2) | 6.2.2 | MIT |
| [json-bigint](https://registry.npmjs.org/json-bigint/1.0.0) | 1.0.0 | MIT |
| [json-schema-traverse](https://registry.npmjs.org/json-schema-traverse/1.0.0) | 1.0.0 | MIT |
| [json-schema-typed](https://registry.npmjs.org/json-schema-typed/8.0.2) | 8.0.2 | BSD-2-Clause |
| [jwa](https://registry.npmjs.org/jwa/2.0.1) | 2.0.1 | MIT |
| [jws](https://registry.npmjs.org/jws/4.0.1) | 4.0.1 | MIT |
| [libbase64](https://registry.npmjs.org/libbase64/1.3.0) | 1.3.0 | MIT |
| [libmime](https://registry.npmjs.org/libmime/5.3.8) | 5.3.8 | MIT |
| [libqp](https://registry.npmjs.org/libqp/2.1.1) | 2.1.1 | MIT |
| [math-intrinsics](https://registry.npmjs.org/math-intrinsics/1.1.0) | 1.1.0 | MIT |
| [media-typer](https://registry.npmjs.org/media-typer/1.1.0) | 1.1.0 | MIT |
| [merge-descriptors](https://registry.npmjs.org/merge-descriptors/2.0.0) | 2.0.0 | MIT |
| [mime-db](https://registry.npmjs.org/mime-db/1.54.0) | 1.54.0 | MIT |
| [mime-types](https://registry.npmjs.org/mime-types/3.0.2) | 3.0.2 | MIT |
| [ms](https://registry.npmjs.org/ms/2.1.3) | 2.1.3 | MIT |
| [negotiator](https://registry.npmjs.org/negotiator/1.0.0) | 1.0.0 | MIT |
| [node-fetch](https://registry.npmjs.org/node-fetch/2.7.0) | 2.7.0 | MIT |
| [nodemailer](https://registry.npmjs.org/nodemailer/8.0.5) | 8.0.5 | MIT-0 |
| [object-assign](https://registry.npmjs.org/object-assign/4.1.1) | 4.1.1 | MIT |
| [object-inspect](https://registry.npmjs.org/object-inspect/1.13.4) | 1.13.4 | MIT |
| [on-exit-leak-free](https://registry.npmjs.org/on-exit-leak-free/2.1.2) | 2.1.2 | MIT |
| [on-finished](https://registry.npmjs.org/on-finished/2.4.1) | 2.4.1 | MIT |
| [once](https://registry.npmjs.org/once/1.4.0) | 1.4.0 | ISC |
| [parse5](https://registry.npmjs.org/parse5/7.3.0) | 7.3.0 | MIT |
| [parseurl](https://registry.npmjs.org/parseurl/1.3.3) | 1.3.3 | MIT |
| [path-key](https://registry.npmjs.org/path-key/3.1.1) | 3.1.1 | MIT |
| [path-to-regexp](https://registry.npmjs.org/path-to-regexp/8.4.0) | 8.4.0 | MIT |
| [pino](https://registry.npmjs.org/pino/10.3.1) | 10.3.1 | MIT |
| [pino-abstract-transport](https://registry.npmjs.org/pino-abstract-transport/3.0.0) | 3.0.0 | MIT |
| [pino-std-serializers](https://registry.npmjs.org/pino-std-serializers/7.1.0) | 7.1.0 | MIT |
| [pkce-challenge](https://registry.npmjs.org/pkce-challenge/5.0.1) | 5.0.1 | MIT |
| [process-warning](https://registry.npmjs.org/process-warning/5.0.0) | 5.0.0 | MIT |
| [proxy-addr](https://registry.npmjs.org/proxy-addr/2.0.7) | 2.0.7 | MIT |
| [qs](https://registry.npmjs.org/qs/6.15.0) | 6.15.0 | BSD-3-Clause |
| [quick-format-unescaped](https://registry.npmjs.org/quick-format-unescaped/4.0.4) | 4.0.4 | MIT |
| [range-parser](https://registry.npmjs.org/range-parser/1.2.1) | 1.2.1 | MIT |
| [raw-body](https://registry.npmjs.org/raw-body/3.0.2) | 3.0.2 | MIT |
| [real-require](https://registry.npmjs.org/real-require/0.2.0) | 0.2.0 | MIT |
| [require-from-string](https://registry.npmjs.org/require-from-string/2.0.2) | 2.0.2 | MIT |
| [router](https://registry.npmjs.org/router/2.2.0) | 2.2.0 | MIT |
| [safe-buffer](https://registry.npmjs.org/safe-buffer/5.2.1) | 5.2.1 | MIT |
| [safe-stable-stringify](https://registry.npmjs.org/safe-stable-stringify/2.5.0) | 2.5.0 | MIT |
| [safer-buffer](https://registry.npmjs.org/safer-buffer/2.1.2) | 2.1.2 | MIT |
| [send](https://registry.npmjs.org/send/1.2.1) | 1.2.1 | MIT |
| [serve-static](https://registry.npmjs.org/serve-static/2.2.1) | 2.2.1 | MIT |
| [setprototypeof](https://registry.npmjs.org/setprototypeof/1.2.0) | 1.2.0 | ISC |
| [shebang-command](https://registry.npmjs.org/shebang-command/2.0.0) | 2.0.0 | MIT |
| [shebang-regex](https://registry.npmjs.org/shebang-regex/3.0.0) | 3.0.0 | MIT |
| [side-channel](https://registry.npmjs.org/side-channel/1.1.0) | 1.1.0 | MIT |
| [side-channel-list](https://registry.npmjs.org/side-channel-list/1.0.0) | 1.0.0 | MIT |
| [side-channel-map](https://registry.npmjs.org/side-channel-map/1.0.1) | 1.0.1 | MIT |
| [side-channel-weakmap](https://registry.npmjs.org/side-channel-weakmap/1.0.2) | 1.0.2 | MIT |
| [smart-buffer](https://registry.npmjs.org/smart-buffer/4.2.0) | 4.2.0 | MIT |
| [socks](https://registry.npmjs.org/socks/2.8.7) | 2.8.7 | MIT |
| [sonic-boom](https://registry.npmjs.org/sonic-boom/4.2.1) | 4.2.1 | MIT |
| [split2](https://registry.npmjs.org/split2/4.2.0) | 4.2.0 | ISC |
| [statuses](https://registry.npmjs.org/statuses/2.0.2) | 2.0.2 | MIT |
| [thread-stream](https://registry.npmjs.org/thread-stream/4.0.0) | 4.0.0 | MIT |
| [toidentifier](https://registry.npmjs.org/toidentifier/1.0.1) | 1.0.1 | MIT |
| [tr46](https://registry.npmjs.org/tr46/0.0.3) | 0.0.3 | MIT |
| [type-is](https://registry.npmjs.org/type-is/2.0.1) | 2.0.1 | MIT |
| [unpipe](https://registry.npmjs.org/unpipe/1.0.0) | 1.0.0 | MIT |
| [url-template](https://registry.npmjs.org/url-template/2.0.8) | 2.0.8 | BSD-3-Clause（原文三条款） |
| [uuid](https://registry.npmjs.org/uuid/9.0.1) | 9.0.1 | MIT |
| [vary](https://registry.npmjs.org/vary/1.1.2) | 1.1.2 | MIT |
| [webidl-conversions](https://registry.npmjs.org/webidl-conversions/3.0.1) | 3.0.1 | BSD-2-Clause |
| [whatwg-url](https://registry.npmjs.org/whatwg-url/5.0.0) | 5.0.0 | MIT |
| [which](https://registry.npmjs.org/which/2.0.2) | 2.0.2 | ISC |
| [wrappy](https://registry.npmjs.org/wrappy/1.0.2) | 1.0.2 | ISC |
| [zod](https://registry.npmjs.org/zod/4.3.6) | 4.3.6 | MIT |
| [zod-to-json-schema](https://registry.npmjs.org/zod-to-json-schema/3.25.2) | 3.25.2 | ISC |
