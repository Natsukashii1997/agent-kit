#!/bin/sh
# 领航员入口（agent-kit#315）。绝大多数会话没有领航任务：看一眼标记就退出，不启动 Node。
# 用法：gate.sh <node> <进度目录> <事件>，由 tools/install.mjs 写进设置。
LC_ALL=C # 按字节比，长消息不卡
node=$1 base=$2 event=$3 here=${0%/*}
case $event in
  start) set -- "$here"/routes/*.json ;;                      # 调用 skill：是不是登记过的
  prompt) set -- "$base"/running/* "$here"/routes/*.json ;;   # 本人发消息：正在领航，或者消息里有登记过的命令
  *) set -- "$base"/running/* ;;
esac
input=
for f; do
  [ -e "$f" ] || continue
  [ -n "$input" ] || {
    input=$(cat) head=$(printf %.500s "$input")
    case $head in *'"session_id"'*) ;; *) head=$input ;; esac # 会话号平时在最前面
  }
  key=${f##*/}
  case $f in
    *.json)
      key=${key%.json}
      case $event$input in start*"$key"* | *"/$key"* | *":$key"*) ;; *) continue ;; esac ;;
    *) case $head in *"\"$key\""*) ;; *) continue ;; esac ;;
  esac
  if printf %s "$input" | "$node" "$here/gate.mjs" "$base" "$event"; then
    [ ! -e "$base/fault/node" ] || rm -f "$base/fault/node"
  else # Node 起不来：放行，告诉本人，好起来之前只说一次
    mkdir -p "$base/fault" 2>/dev/null
    [ -e "$base/fault/node" ] || { : >"$base/fault/node"; printf '{"systemMessage":"领航程序没跑起来，这次没人把关"}'; }
  fi
  exit 0
done
exit 0
