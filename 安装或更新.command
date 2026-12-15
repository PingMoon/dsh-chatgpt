#!/bin/zsh -f
set -eu
PATH=/usr/bin:/bin:/usr/sbin:/sbin
umask 077

fail() { print -u2 -r -- "安装未完成。$1"; exit 1; }

version=0.3.8
expected='41b66da4cb7e467243fe60d88ce5777f7ff95bd447777fafbaff7a453a612624'
name="dsh-chatgpt-$version.tgz"
archive="${0:A:h}/$name"
[[ -f "$archive" ]] || archive="${0:A:h}/dist/$name"
root="${DSH_HOME:-$HOME/.dsh}"
bundles="$root/local-packages/dsh-chatgpt"
target="$bundles/$name"
manifest="$root/profiles/desktop/node_modules/dsh-chatgpt/package.json"
dsh="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"

[[ -x "$dsh" ]] || fail "请先把 DeepSeek Harness 安装到「应用程序」，打开一次并按 ⌘Q 完全退出。"
[[ -f "$root/profiles/desktop/package.json" ]] || fail "请先打开一次 DeepSeek Harness，按 ⌘Q 完全退出，再重新运行此脚本。"
[[ -f "$archive" ]] || fail "找不到 $name。请完整解压后再双击此脚本。"
mkdir -p "$bundles"
zmodload zsh/system
: >> "$bundles/.install.lock"
zsystem flock -t 0 "$bundles/.install.lock" || fail "另一个安装窗口正在运行，请等待它完成。"

tmp=$(mktemp "$bundles/.incoming.XXXXXXXX")
trap 'rm -f "$tmp"' EXIT
cp "$archive" "$tmp"
digest=$(shasum -a 256 < "$tmp")
[[ ${digest%% *} == "$expected" ]] || fail "安装包校验失败，请重新获取完整压缩包。"
if [[ -e "$target" || -L "$target" ]]; then
  [[ -f "$target" && ! -L "$target" ]] && cmp -s "$tmp" "$target" ||
    fail "同版本的本地安装包内容不同，已保留原文件。请使用新版本。"
else
  mv -n "$tmp" "$target"
fi

installed=$(plutil -extract version raw -o - "$manifest" 2>/dev/null || true)
if [[ "$installed" == "$version" ]]; then
  print "已安装 PingMoon Connect $version，跳过重复安装。"
else
  print "正在安装 PingMoon Connect $version，下载依赖可能需要几分钟。"
  "$dsh" plugin --profile desktop add --ignore-scripts "$target" ||
    fail "请检查上方提示和网络连接，确认 DeepSeek Harness 已打开过一次并按 ⌘Q 完全退出，再重试。"
  print "PingMoon Connect $version 安装完成。"
fi
print "更新后请按 ⌘Q 完全退出 DeepSeek Harness，再重新打开。"
print "登录入口在「设置 → 模型」中。登录后在新会话的模型菜单中选择 ChatGPT。"
