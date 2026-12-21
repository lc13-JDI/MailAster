#!/bin/bash
set -euo pipefail
umask 077
unset NODE_OPTIONS NODE_PATH
fail() { printf '%s\n' "$*" >&2; exit 1; }
[[ $# == 0 ]] || fail "请直接打开 install.command。"
[[ $(/usr/bin/uname -s) == Darwin && $(/usr/bin/uname -m) == arm64 ]] || fail "此测试包需要 Apple 芯片 Mac，请在原生终端中运行。"
os_version=$(/usr/bin/sw_vers -productVersion)
[[ ${os_version%%.*} -ge 26 ]] || fail "此测试包需要 macOS 26 或更新版本，当前为 $os_version。"
cd -P -- "$(dirname -- "$0")"
source_dir=$PWD
archive="$source_dir/distribution/mailaster-0.1.0-dev.12.tgz"
pkg_sha=904cd2ee7dce93929aecfb4ca99984fb76373f238581a68aa70e787796e3c0d8
node_sha=2e3f1286a7eb3736346ed1803e458a0ff909e2b2d5bc746144dcb76970e9b99d
node_archive_sha=fb526811860f81dcac7dd8b2b55eca4accfc5d61c3b7c2508f2639faee8a738d
node_base=node-v22.23.1-darwin-arm64
digest() { local h; h=$(/usr/bin/shasum -a 256 < "$1") && printf '%s' "${h%% *}"; }
[[ -f "$archive" && $(digest "$archive") == "$pkg_sha" ]] || fail "MailAster 安装包缺失或校验失败。请重新下载并解压完整的源码 ZIP。"
source "$source_dir/scripts/public-macos/find-codex.sh"
codex=$(find_codex) || fail "请安装或更新 Codex 桌面版，再重新打开 install.command。"
stage=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/mailaster-install.XXXXXXXX")
trap '/bin/rm -rf -- "$stage"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
app="$HOME/Library/Application Support/MailAster"
node=
license=
check_node() {
  [[ -n "$1" && "$1" = /* && -f "$1" && -x "$1" ]] || return 1
  [[ $(digest "$1") == "$node_sha" ]] || return 1
  /usr/bin/codesign --verify --strict -R '=identifier "node" and anchor apple generic and certificate leaf[subject.OU] = "HX7739G8FX" and cdhash H"59cdea89a982b05f23e756c08115bebc555ff092"' "$1" 2>/dev/null
}
for candidate in "$app/runtime/node" "${MAILASTER_NODE:-}" "$(command -v node || true)" "$HOME/.nvm/versions/node/v22.23.1/bin/node" /opt/homebrew/bin/node /usr/local/bin/node; do
  if check_node "$candidate"; then
    node=$candidate
    node_dir=$(dirname -- "$node")
    for notice in "$node_dir/LICENSE" "$node_dir/../LICENSE" "$node_dir/../share/doc/node/LICENSE"; do
      if [[ -s "$notice" ]]; then license=$notice; break; fi
    done
    if [[ -n "$license" ]]; then break; fi
    node=
  fi
done
if [[ -z "$node" ]]; then
  download=${MAILASTER_NODE_ARCHIVE:-"$stage/$node_base.tar.xz"}
  if [[ -z "${MAILASTER_NODE_ARCHIVE:-}" ]]; then
    printf '%s\n' '正在从 Node.js 官网下载并校验 macOS ARM64 运行时 22.23.1。'
    /usr/bin/curl -fL --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 15 \
      "https://nodejs.org/dist/v22.23.1/$node_base.tar.xz" -o "$download" || fail "未能下载官方运行时。请检查网络后重新运行。"
  fi
  [[ -f "$download" && $(digest "$download") == "$node_archive_sha" ]] || fail "Node.js 官方归档摘要不符，请检查下载后重试。"
  /usr/bin/tar -xJf "$download" -C "$stage" "$node_base/bin/node" "$node_base/LICENSE"
  node="$stage/$node_base/bin/node"
  license="$stage/$node_base/LICENSE"
  check_node "$node" || fail "Node.js 可执行文件的官方签名或摘要校验失败。"
fi
"$node" "$source_dir/scripts/public-macos/install.mjs" install "$source_dir" "$node" "$license" "$codex"
