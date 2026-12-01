#!/usr/bin/env python3
"""上下文提醒钩子（agent-kit#105）的单元测试：用临时会话记录驱动脚本，只看输出和提醒记录。"""
import json
import hashlib
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, BrokenBarrierError
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

import context_handoff

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "context_handoff.py"
EXAMPLE = HERE.parent.parent / "config" / "context-handoff.example.json"
GLOBAL_RULE = HERE.parent.parent / "global" / "claude" / "CLAUDE.md"


def assistant(tokens, sidechain=False):
    return {"type": "assistant", "isSidechain": sidechain,
            "message": {"usage": {"input_tokens": tokens, "cache_read_input_tokens": 0,
                                  "cache_creation_input_tokens": 0}}}


class ContextHandoff(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.transcript = self.tmp / "t.jsonl"
        self.state = self.tmp / "state" / "nested"  # 状态目录不存在时要自己建

    def write(self, *records):
        self.transcript.write_text("\n".join(json.dumps(r) for r in records) + "\n")

    def run_hook(self, **event):
        ev = {"session_id": "s-1", "hook_event_name": "UserPromptSubmit",
              "transcript_path": str(self.transcript), **event}
        res = subprocess.run([sys.executable, "-B", str(SCRIPT), "--config", str(EXAMPLE),
                              "--state-dir", str(self.state)],
                             input=json.dumps(ev), capture_output=True, text=True, timeout=10)
        self.assertEqual(res.returncode, 0, res.stderr)
        return json.loads(res.stdout)["hookSpecificOutput"] if res.stdout.strip() else None

    def test_below_threshold_silent(self):
        self.write(assistant(400_000))
        self.assertIsNone(self.run_hook())

    def test_crossing_reminds_once_with_single_start_rule(self):
        self.write(assistant(520_000))
        out = self.run_hook()
        self.assertEqual(out["hookEventName"], "UserPromptSubmit")
        text = out["additionalContext"]
        self.assertIn("约 52%", text)
        # 2026-12-06：到线只是建议；明确授权无人托管的原地接着做、不另发消息；其余做得完就做完、否则在最近的干净断点交接。
        # 钩子正文、交接卡格式、全局第 5 节分开核，任何一处单独退回旧口径都要变红（#243 审查 P1-03）
        body, _, card = text.partition("\n\n# 交接卡格式与接手开工规则")
        self.assertTrue(card, "交接卡格式要附在提醒正文后面")
        for where, part in (("钩子正文", body), ("交接卡格式", card), ("全局第 5 节", next(l for l in GLOBAL_RULE.read_text(encoding="utf-8").splitlines() if l.startswith("- 交接：")))):
            self.assertIn("建议", part, where)
            self.assertIn("不是硬性要求", part, where)
            self.assertIn("明确授权本任务无人托管", part, where)
            self.assertIn("原地接着做", part, where)
            self.assertIn("不另发消息", part, where)  # 无人托管时不另发飞书或别的消息
            self.assertNotIn("不要问我任何问题", part, where)  # 授权要明确，不拿随口一句当授权（#243 审查 P1-02、P1-03）
            self.assertIn("明显在当前上下文里做得完", part, where)
            self.assertIn("最近的干净断点", part, where)
            self.assertNotIn("不中途停", part, where)
            self.assertNotIn("不要中途停", part, where)
        self.assertIn("会话自己启动，不等常浩点「开始」", text)  # 2026-12-02：不再等常浩点开始（原 agent-kit#88 的唯一开始入口作废）
        self.assertIn("initiation=user_asked", text)
        self.assertIn("已自动启动新会话接着做", text)
        # 启动失败的退路：退回出卡加请回复「开始」，用 own_initiative，且说明收尾钩子认这张卡
        self.assertIn("自动启动失败，请回复「开始」", text)
        self.assertIn("initiation=own_initiative", text)
        self.assertIn("## 交接卡格式", text)
        self.assertIn("启动失败（工具报错）", text)
        self.assertIn("这张卡只代替「开始」那一个按钮", text)
        self.assertIn("出卡也失败", text)
        # 瘦身 B 节：交接卡格式和接手开工规则从全局搬到钩子旁，原文附在提醒后面
        self.assertIn("⑦ 把本文件「接手会话怎么开工」一节原样附在最后", text)
        self.assertIn("## 接手会话怎么开工", text)
        self.assertIsNone(self.run_hook(), "同一阈值只提醒一次")
        self.write(assistant(720_000))
        self.assertIn("已越过 70% 交接线", self.run_hook(hook_event_name="PostToolUse")["additionalContext"])

    def test_format_file_missing_points_to_source(self):
        # 运行目录里的交接卡格式缺了（#181 审查 P2-04）：照样提醒，并指出去哪读格式；同一阈值仍只提醒一次
        import shutil
        alone = self.tmp / "alone"
        alone.mkdir()
        shutil.copy(SCRIPT, alone / "context_handoff.py")
        self.write(assistant(520_000))
        ev = {"session_id": "s-2", "hook_event_name": "UserPromptSubmit", "transcript_path": str(self.transcript)}
        run = lambda: subprocess.run([sys.executable, "-B", str(alone / "context_handoff.py"), "--config", str(EXAMPLE),
                                      "--state-dir", str(self.state)], input=json.dumps(ev), capture_output=True, text=True, timeout=10)
        res = run()
        self.assertEqual(res.returncode, 0, res.stderr)
        text = json.loads(res.stdout)["hookSpecificOutput"]["additionalContext"]
        self.assertIn("约 52%", text)
        self.assertIn("没读到交接卡格式文件", text)
        self.assertIn("agent-kit hooks/context-handoff/交接卡格式.md", text)
        self.assertEqual(run().stdout.strip(), "")

    def test_skips_sidechain_and_zero_usage(self):
        self.write(assistant(900_000, sidechain=True), assistant(0))
        self.assertIsNone(self.run_hook())

    def test_subagent_event_skipped(self):
        self.write(assistant(900_000))
        self.assertIsNone(self.run_hook(agent_id="a-1"))
        self.assertFalse(self.state.exists())

    def test_bad_input_never_blocks(self):
        res = subprocess.run([sys.executable, "-B", str(SCRIPT), "--config", str(EXAMPLE),
                              "--state-dir", str(self.state)],
                             input="not json", capture_output=True, text=True, timeout=10)
        self.assertEqual((res.returncode, res.stdout), (0, ""))

    def test_bad_state_recovers_and_reminds(self):
        self.write(assistant(520_000))
        self.state.mkdir(parents=True)
        marker = self.state / (hashlib.sha256(b"s-1").hexdigest()[:16] + ".json")
        marker.write_text("[0.5,", encoding="utf-8")
        out = self.run_hook()
        self.assertIn("约 52%", out["additionalContext"])
        self.assertEqual(json.loads(marker.read_text(encoding="utf-8")), [0.5])

    def test_concurrent_hooks_remind_once_and_keep_all_thresholds(self):
        workers = 12
        start = Barrier(workers)
        read_barrier = Barrier(workers)
        original_read_state = context_handoff.read_state

        def synchronized_read(path):
            state = original_read_state(path)
            try:
                read_barrier.wait(timeout=1)
            except BrokenBarrierError:
                pass
            return state

        def run_one():
            start.wait(timeout=5)
            return context_handoff.record_due_thresholds(
                self.state, "s-1", 0.9, [0.5, 0.7])

        with mock.patch.object(context_handoff, "read_state", synchronized_read):
            with ThreadPoolExecutor(max_workers=workers) as pool:
                results = list(pool.map(lambda _: run_one(), range(workers)))
        self.assertEqual(sum(bool(due) for due in results), 1,
                         "同一阈值只应由一个并发调用领取")
        marker = self.state / (hashlib.sha256(b"s-1").hexdigest()[:16] + ".json")
        self.assertEqual(json.loads(marker.read_text(encoding="utf-8")), [0.5, 0.7])
        self.assertEqual(sorted(p.name for p in self.state.iterdir()),
                         [marker.name, marker.stem + ".lock"])

    def test_atomic_state_write_leaves_no_temporary_file(self):
        self.write(assistant(520_000))
        self.assertIsNotNone(self.run_hook())
        files = list(self.state.iterdir())
        self.assertEqual(len(files), 2)
        self.assertTrue(any(path.suffix == ".json" for path in files))
        self.assertTrue(any(path.suffix == ".lock" for path in files))


if __name__ == "__main__":
    unittest.main()
