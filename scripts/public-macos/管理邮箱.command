#!/bin/bash
set -u
base=$(cd -P -- "$(dirname -- "$0")" && pwd)
mail="$base/bin/mailaster"
config="$base/codex-marketplace/plugins/mailaster/.mcp.json"
if [[ -f "$config" && ! -L "$config" ]]; then
  for key in MAILASTER_CONFIG_DIR MAILASTER_LOG_DIR MAILASTER_DOWNLOAD_DIR; do
    value=$("$base/runtime/node" -e 'const s=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).mcpServers.mailaster.env[process.argv[2]];if(typeof s!=="string"||!s.startsWith("/")||/[\r\n\0]/.test(s))process.exit(1);process.stdout.write(s)' "$config" "$key") || exit 1
    export "$key=$value"
  done
fi
[[ -t 0 && -t 1 ]] || { echo '请本人在终端打开管理邮箱.command。'; exit 1; }
alias_prompt() {
  printf '本地别名（如 work，使用字母、数字、下划线或短横线）：'
  IFS= read -r alias && [[ "$alias" =~ ^[a-zA-Z0-9_-]{1,80}$ ]] || { echo '请输入有效的本地别名。'; return 1; }
}
while true; do
  printf '\n%s\n' '1 绑定邮箱    2 检查连接    3 更换授权码    4 解除绑定' '5 查询投递结果    6 列出已绑定邮箱    7 升级后授权钥匙串访问    0 退出'
  printf '请选择：'; IFS= read -r choice || exit 0
  case "$choice" in
    1)
      printf '%s\n' '1 QQ    2 复旦大学云邮箱（@m.fudan.edu.cn）    3 网易 163' '4 复旦大学电子邮箱（@fudan.edu.cn，仅查信、下载附件和标为已读）'
      printf '请选择：'; IFS= read -r number || exit 0
      case "$number" in 1) preset=qq;; 2) preset=fudan;; 3) preset=163;; 4) preset=fudan-mail;; *) echo '请选择 1 至 4。'; continue;; esac
      alias_prompt || continue
      echo '请在即将打开的本机窗口内填写完整邮箱地址和客户端专用密码或授权码。'
      "$mail" account add "$alias" "$preset" ;;
    2|3|4)
      alias_prompt || continue
      case "$choice" in
        2) "$mail" account check "$alias";;
        3) "$mail" account reauth "$alias";;
        4) printf '解除 %s 会移除本机绑定。请再输入一次该别名确认：' "$alias"
           IFS= read -r confirm && [[ "$confirm" == "$alias" ]] && "$mail" account remove "$alias";;
      esac ;;
    5) printf '请输入投递编号：'; IFS= read -r id || exit 0
       [[ "$id" =~ ^[a-f0-9]{8}$ ]] && "$mail" status "$id" ;;
    6) printf '%s\n' '{}' | "$mail" tool list_accounts | "$base/runtime/node" -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{try{const r=JSON.parse(s);if(r.isError)throw Error();const t=r.content[0].text;console.log(t.includes("No accounts configured")?"尚未绑定邮箱。请选择 1。":t)}catch{console.error("账号列表读取失败。");process.exitCode=1}})' ;;
    7)
      alias_prompt || continue
      "$mail" account authorize-upgrade "$alias" && "$mail" account authorize-upgrade "$alias" --check-only ;;
    0) exit 0;; *) echo '请选择菜单中的编号。';;
  esac
done
