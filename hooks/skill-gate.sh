#!/bin/sh
# skill 自带的闸，会话重开以后接着管（#354，只装 Claude Code）。
# Claude Code 把 SKILL.md 里声明的钩子记在进程里，会话退出再重开就没了。自动化体检的点名闸头一回跑时，按会话号留一张条子，
# 写着自己在哪；这里看见有条子，就把同一份输入交给它再判一遍，它怎么判就怎么算。只认装在 ~/.claude/skills 里的闸。
# 没有条子的会话看一眼就退出，不启动 Python。用法：skill-gate.sh <python3>，由 tools/install.mjs 写进设置。
LC_ALL=C # 按字节比，长命令不卡
input=
for note in "$HOME/Library/Application Support/my-skills/gates"/*; do
  [ -f "$note" ] || continue
  [ -n "$input" ] || { input=$(cat); head=$(printf %.500s "$input"); } # 会话号在最前面
  case $head in *"\"${note##*/}\""*) ;; *) continue ;; esac
  gate=$(cat "$note")
  case $gate in *..*) exit 0 ;; "$HOME/.claude/skills/"*) ;; *) exit 0 ;; esac
  [ -f "$gate" ] && [ -r "$gate" ] || exit 0 # 打不开的文件 Python 退出码是 2，等于这个会话的命令全拦
  printf %s "$input" | "$1" "$gate"
  exit
done
exit 0
