#!/bin/sh
# 领航员入口（agent-kit#315）。绝大多数会话没有领航任务：看一眼标记就退出，不启动 Node。
# 用法：gate.sh <node> <进度目录> <事件>，由 tools/install.mjs 写进设置。
node=$1 base=$2 event=$3 here=${0%/*}
case $event in
  start) set -- "$here"/routes/*.json ;;                      # 调用 skill：是不是登记过的
  prompt) set -- "$base"/running/* "$here"/routes/*.json ;;   # 本人发消息：正在领航，或者消息里有登记过的命令
  *) set -- "$base"/running/* ;;
esac
input=
for f; do
  [ -e "$f" ] || continue
  [ -n "$input" ] || input=$(cat)
  key=${f##*/}
  case $event$f in prompt*.json) key=/${key%.json} ;; *) key=${key%.json} ;; esac
  case $input in
    *"$key"*)
      printf '%s' "$input" | "$node" "$here/gate.mjs" "$base" "$event" && exit 0
      # Node 起不来：放行，告诉本人，只说一次
      mkdir -p "$base/fault" 2>/dev/null
      [ -e "$base/fault/node" ] || { : >"$base/fault/node"; printf '{"systemMessage":"领航程序没跑起来，这次没人把关"}'; }
      exit 0 ;;
  esac
done
exit 0
