#!/bin/sh
set -eu
umask 077

fail() { printf '%s\n' "$*" >&2; exit 1; }
reuse=
if [ "${1:-}" = --existing-config ]; then
  [ "$#" -ge 2 ] || fail "--existing-config 需要已有账号目录的绝对路径。"
  reuse=$2
  case "$reuse" in /*) ;; *) fail "请使用账号目录的绝对路径。" ;; esac
  [ -f "$reuse/accounts.json" ] && [ ! -L "$reuse/accounts.json" ] || fail "指定目录缺少已有的账号配置。"
  shift 2
fi
[ "$#" -le 1 ] || fail "用法：setup-acceptance-macos.sh [--existing-config 账号目录] [本地 MailAster.tgz]"
[ "$(uname -s)" = Darwin ] || fail "请在要验收的 macOS 用户下运行。"
[ -t 0 ] && [ -t 1 ] || fail "请本人在终端运行此脚本。"

MAILASTER_NODE=$(node -p 'process.execPath')
export MAILASTER_NODE
script_dir=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)
repo_dir=$(dirname -- "$script_dir")
manifest_version='const p = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
if (p.name !== "mailaster" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(p.version)) process.exit(1);
console.log(p.version);'
repo_version=
if [ "$#" -eq 0 ]; then
  repo_version=$("$MAILASTER_NODE" -e "$manifest_version" < "$repo_dir/package.json")
  archive="$repo_dir/artifacts/local-publisher/mailaster-$repo_version.tgz"
else
  case "$1" in /*) archive=$1 ;; *) archive="$PWD/$1" ;; esac
fi
[ -f "$archive" ] || fail "找不到本地安装包：$archive"
version=$(tar -xzOf "$archive" package/package.json | "$MAILASTER_NODE" -e "$manifest_version") || fail "无法核对包名及版本。"
[ -z "$repo_version" ] || [ "$repo_version" = "$version" ] || fail "安装包与仓库版本不符。"
# Do this before npm can replace a previously installed launcher of the same version.
tar -xzOf "$archive" package/package.json | "$MAILASTER_NODE" -e '
  const fs = require("node:fs"), cp = require("node:child_process"), crypto = require("node:crypto");
  const pkg = JSON.parse(fs.readFileSync(0,"utf8")), sig = pkg.mailasterBuild?.signing;
  if (pkg.bin?.mailaster !== "dist/mailaster" || !sig || sig.identifier !== "io.github.lc13-jdi.mailaster") process.exit(1);
  if (sig.mode === "adhoc") {
    if (sig.workerVerification !== "local-publisher" || !/^[a-f0-9]{64}$/.test(sig.launcherSha256)) process.exit(1);
    const data = cp.execFileSync("/usr/bin/tar",["-xzOf",process.argv[1],"package/dist/mailaster"],{maxBuffer:8*1024*1024});
    if (crypto.createHash("sha256").update(data).digest("hex") !== sig.launcherSha256) process.exit(1);
    const tag = Buffer.from("MailAster P256 publisher v1\0");
    const offset = data.indexOf(tag), point = data.subarray(offset+tag.length,offset+tag.length+65);
    if (offset<0 || point.length!==65 || point[0]!==4) process.exit(1);
    const pub = crypto.createPublicKey({format:"jwk",key:{kty:"EC",crv:"P-256",x:point.subarray(1,33).toString("base64url"),y:point.subarray(33).toString("base64url")}});
    if (crypto.createHash("sha256").update(pub.export({type:"spki",format:"der"})).digest("hex")!==sig.publisherSpkiSha256) process.exit(1);
    const member = n => cp.execFileSync("/usr/bin/tar",["-xzOf",process.argv[1],"package/dist/"+n],{maxBuffer:128*1024*1024});
    if (!crypto.verify("sha256",member("mailaster-worker.cjs"),pub,member("mailaster-worker.sig"))) process.exit(1);
  } else {
    const os=require("node:os"), path=require("node:path");
    if (!["developer-id","apple-development","local"].includes(sig.mode) ||
        !sig.designatedRequirement?.startsWith("designated => identifier \"io.github.lc13-jdi.mailaster\" and ")) process.exit(1);
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"mailaster-setup-sign-"));
    try {
      const file=path.join(tmp,"mailaster");
      fs.writeFileSync(file,cp.execFileSync("/usr/bin/tar",["-xzOf",process.argv[1],"package/dist/mailaster"],{maxBuffer:8*1024*1024}));
      const info=cp.spawnSync("/usr/bin/codesign",["--display","--verbose=3","-r-",file],{encoding:"utf8"});
      if (info.status!==0 || info.stdout.trim()!==sig.designatedRequirement || /^Signature=adhoc$/m.test(info.stderr)) throw Error("signature");
      cp.execFileSync("/usr/bin/codesign",["--verify","--strict","-R","="+sig.designatedRequirement.slice("designated => ".length),file],{stdio:"pipe"});
    } finally { fs.rmSync(tmp,{recursive:true,force:true}); }
  }
' "$archive" || fail "真实账号验收需要固定启动器或稳定证书签名包。请使用本机发布者制作的包。"


base="$HOME/.mailaster-acceptance"
suite="$base/$version"
prefix="$suite/install"
if [ -n "$reuse" ]; then
  MAILASTER_CONFIG_DIR=$reuse
elif [ -z "${MAILASTER_CONFIG_DIR:-}" ] && [ -s "$base/accounts/accounts.json" ]; then
  MAILASTER_CONFIG_DIR="$base/accounts"
elif [ -z "${MAILASTER_CONFIG_DIR:-}" ]; then
  # Respect historical bindings. When multiple old suites exist, the caller
  # must identify its own config rather than bind new copies in this version.
  for old in "$base"/0.*/accounts; do
    [ -s "$old/accounts.json" ] || continue
    [ -z "${MAILASTER_CONFIG_DIR:-}" ] || fail "有多个旧验收目录，请用 --existing-config 指定正在使用的账号目录。"
    MAILASTER_CONFIG_DIR=$old
    reuse=$old
  done
  MAILASTER_CONFIG_DIR=${MAILASTER_CONFIG_DIR:-"$base/accounts"}
fi
case "$MAILASTER_CONFIG_DIR" in /*) ;; *) fail "MAILASTER_CONFIG_DIR 需要绝对路径。" ;; esac
export MAILASTER_CONFIG_DIR MAILASTER_LOG_DIR="$suite/logs" MAILASTER_DOWNLOAD_DIR="$suite/downloads"
for dir in "$base" "$suite" "$prefix" "$MAILASTER_CONFIG_DIR" "$MAILASTER_LOG_DIR" "$MAILASTER_DOWNLOAD_DIR" "$suite/npm-cache"; do
  [ ! -L "$dir" ] || fail "验收目录是符号链接，请核对：$dir"
  mkdir -p "$dir"
done
npm install --offline --global --prefix "$prefix" --userconfig /dev/null --cache "$suite/npm-cache" \
  --ignore-scripts --no-audit --no-fund "$archive"
bin="$prefix/bin/mailaster"
"$bin" --help >/dev/null || fail "原生启动检查未通过，请核对安装包及官方 Node 版本。"
printf 'MailAster %s\n程序：%s\nMAILASTER_NODE=%s\nMAILASTER_CONFIG_DIR=%s\nMAILASTER_LOG_DIR=%s\nMAILASTER_DOWNLOAD_DIR=%s\n' \
  "$version" "$bin" "$MAILASTER_NODE" "$MAILASTER_CONFIG_DIR" "$MAILASTER_LOG_DIR" "$MAILASTER_DOWNLOAD_DIR"

metadata="$MAILASTER_CONFIG_DIR/accounts.json"
for preset in qq fudan 163; do
  test_alias="accept-$preset"
  account_state=$("$MAILASTER_NODE" -e '
    const fs = require("node:fs");
    const [file, alias, preset] = process.argv.slice(1);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) process.exit(1);
    const accounts = stat ? JSON.parse(fs.readFileSync(file, "utf8")).accounts : {};
    if (!accounts || typeof accounts !== "object" || Array.isArray(accounts)) process.exit(1);
    if (!Object.hasOwn(accounts, alias)) console.log("missing");
    else if (accounts[alias].provider === "imap" && accounts[alias].preset === preset) console.log("bound");
    else process.exit(1);' "$metadata" "$test_alias" "$preset" 2>/dev/null) || fail "请核对验收配置与别名 $test_alias。"
  if [ "$account_state" = bound ]; then
    "$bin" account check "$test_alias" || fail "$test_alias 已有绑定，检查失败；请核对上述诊断。"
  elif [ -n "$reuse" ]; then
    fail "已有配置缺少 $test_alias，请检查账号目录；本次升级保留原绑定。"
  else
    printf '请在本机窗口绑定 %s。\n' "$test_alias"
    "$bin" account add "$test_alias" "$preset" || fail "$test_alias 未完成绑定。准备好后可重跑同一命令。"
  fi
done
printf '验收账号已就绪：accept-qq、accept-fudan、accept-163。\n'
