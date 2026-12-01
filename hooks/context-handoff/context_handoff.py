"""UserPromptSubmit / PostToolUse hook：会话上下文越过阈值时，提醒 Claude 到断点提出交接卡。

PostToolUse 让长时间自主运行的一轮里也能及时触发，不必等用户下一条消息。

上下文用量取会话记录里最近一条主会话 assistant 消息的
input + cache_read + cache_creation tokens。每个阈值每个会话只提醒一次。
任何异常都静默跳过，不阻塞用户请求。

由 agent-kit 安装（agent-kit#105）：脚本在状态目录 runtime/ 副本里，
--config / --state-dir 指向状态目录 context-handoff/ 下的配置和提醒记录；
不带参数时仍用脚本旁边的 config.json 和 state/。
"""
import argparse
import fcntl
import hashlib
import json
import math
import os
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
TAIL_BYTES = 4 * 1024 * 1024

REMINDER = (
    "【上下文提醒】当前会话上下文约 {pct}%（{tokens:,} / {window:,} tokens），"
    "已越过 {th}% 交接线，建议交接，不是硬性要求。"
    "常浩明确授权本任务无人托管的：不交接、不出交接卡、不另发消息告诉他，原地接着做，下面的交接步骤都不用管。"
    "其余情况：剩下的活明显在当前上下文里做得完的，接着做完；否则不再开新的步骤，在最近的干净断点交接：把手上这一步做到干净的断点"
    "（不留改了一半的文件；项目有交接文档就先更新），然后在本轮收尾、调用 wrap_up 之前，"
    "用 mcp__ccd_session__start_session 直接启动交接会话：initiation=user_asked，"
    "context=fresh，use_worktree=false（留在当前工作区和分支），"
    "title 以「【交接】」开头，title 与 prompt 按下面的「交接卡格式」写，"
    "启动前先按「交接卡格式」查会话关系（get_session self、list_sessions linked）：两个查询都成功、本会话既不是别的会话启动的子任务、"
    "也没有没做完的子会话，才在启动后移到顶层；其余情况（含查询报错）不移到顶层，本会话留作中继，按「交接卡格式」把新会话的结果往上转、把子会话的通知转给新会话。"
    "启动成功后按顺序走：① mcp__ccd_window__open_session_in 用 target=focus 调一次；② focus 被拒就改 split 再调一次，split 也不行就不再试；"
    "③ 判定可以移时，用 mcp__ccd_session_mgmt__detach_session 把新会话移到顶层，调一次，被拒或报错不再试；"
    "④ 不管前三步结果如何都继续完成交接，答复里写明新会话打开了没有、移到顶层了没有及原因（工具返回没切换也算没打开）；然后结束本轮。"
    "会话自己启动，不等常浩点「开始」：启动本身不放「开始」类按钮；同一轮若还有别的要常浩回话的事，wrap_up 照常带 ask 和 actions。"
    "最终答复第一句按实际结果写：启动成功写「上下文已到约 {pct}%，已自动启动新会话接着做」；"
    "工具报错（启动失败）就不要写这句，改用同一工具出一张待点击的交接卡（initiation=own_initiative，其余相同，不再重试自动启动），"
    "第一句写「上下文已到约 {pct}%，自动启动失败，请回复「开始」或点交接卡上的 Start」，状态〔等你操作〕，下一步写「回复『开始』」，"
    "这张卡只代替「开始」那一个按钮：同一轮还有别的要常浩回的事，仍要带 ask 和 actions；出卡也失败就按实际结果写〔受阻〕，要他回话的照常带按钮框。"
    "若本会话已经启动过交接会话，不重复启动。"
)
# 交接卡格式和接手开工规则（瘦身 B 节从原全局第 5 节搬来），原文附在提醒后面；读不到就指路
FORMAT = HERE / "交接卡格式.md"
FORMAT_MISSING = "（没读到交接卡格式文件 {path}，请先读 agent-kit hooks/context-handoff/交接卡格式.md 再出卡。）"


def save_state(path: Path, value: list) -> None:
    """在同目录写临时文件并原子替换提醒记录。"""
    fd, temporary = tempfile.mkstemp(prefix=".context-handoff-", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(value, stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def read_state(path: Path) -> list:
    """坏记录按空列表处理，后续提醒会原子修复它。"""
    if not path.exists():
        return []
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    if not isinstance(value, list) or any(
            isinstance(item, bool) or not isinstance(item, (int, float))
            or not math.isfinite(item) for item in value):
        return []
    return value


def record_due_thresholds(state_dir: Path, session_id: str, ratio: float,
                          thresholds: list) -> list:
    """加锁读取并更新会话记录，返回本次新越过的阈值。"""
    state_dir.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256(session_id.encode()).hexdigest()[:16]
    marker = state_dir / (digest + ".json")
    lock_path = state_dir / (digest + ".lock")
    lock_fd = os.open(lock_path, os.O_WRONLY | os.O_CREAT, 0o600)
    with os.fdopen(lock_fd, "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        done = read_state(marker)
        due = [threshold for threshold in thresholds
               if ratio >= threshold and threshold not in done]
        if due:
            save_state(marker, sorted(set(done) | set(due)))
        return due


def reminder_text(**kw):
    try:
        fmt = FORMAT.read_text(encoding="utf-8")
    except OSError:
        fmt = FORMAT_MISSING.format(path=FORMAT)
    return REMINDER.format(**kw) + "\n\n" + fmt


def context_tokens(transcript: Path):
    with open(transcript, "rb") as f:
        f.seek(0, os.SEEK_END)
        f.seek(max(0, f.tell() - TAIL_BYTES))
        lines = f.read().splitlines()
    for line in reversed(lines):
        try:
            o = json.loads(line)
        except ValueError:
            continue
        m = o.get("message")
        if o.get("type") != "assistant" or o.get("isSidechain") or not isinstance(m, dict):
            continue
        u = m.get("usage") or {}
        total = (u.get("input_tokens", 0) + u.get("cache_read_input_tokens", 0)
                 + u.get("cache_creation_input_tokens", 0))
        if total:  # 额度用完等 <synthetic> 消息用量为 0，跳过继续往前找
            return total
    return None


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", type=Path, default=HERE / "config.json")
    ap.add_argument("--state-dir", type=Path, default=HERE / "state")
    args = ap.parse_args(argv)
    try:
        event = json.load(sys.stdin)
        if event.get("agent_id"):  # 子代理里的工具调用不提醒，留给主会话
            return
        config = json.loads(args.config.read_text(encoding="utf-8"))
        tokens = context_tokens(Path(event["transcript_path"]))
        if not tokens:
            return
        window = config["context_window"]
        ratio = tokens / window
        due = record_due_thresholds(args.state_dir, event["session_id"],
                                    ratio, config["thresholds"])
        if not due:
            return
        th = max(due)
        print(json.dumps({"hookSpecificOutput": {
            "hookEventName": event["hook_event_name"],
            "additionalContext": reminder_text(
                pct=round(ratio * 100), tokens=tokens, window=window, th=round(th * 100)),
        }}, ensure_ascii=False))
    except Exception:
        pass


if __name__ == "__main__":
    main()
