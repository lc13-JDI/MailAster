#!/bin/bash
set -euo pipefail
base=$(cd -P -- "$(dirname -- "$0")" && pwd)
source "$base/helpers/find-codex.sh"
if [[ $# != 1 || "$1" != --yes ]]; then
  [[ $# == 0 && -t 0 && -t 1 ]] || { echo '请在终端打开此入口，或使用 --yes。' >&2; exit 1; }
  printf '卸载 MailAster 软件和本次注册的插件。已有账号和钥匙串将保留。输入「卸载」确认：'
  IFS= read -r answer && [[ "$answer" == 卸载 ]] || exit 0
fi
codex=$(find_codex) || { echo '请重新安装或打开 Codex 桌面版，再移除其插件。' >&2; exit 1; }
exec "$base/runtime/node" "$base/helpers/install.mjs" uninstall "$codex"
