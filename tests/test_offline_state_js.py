"""离线写 reducer 的 Node 回归测试入口（无 npm 依赖，Node 不可用时可跳过）。"""
import shutil
import subprocess
from pathlib import Path

import pytest


@pytest.mark.skipif(shutil.which("node") is None, reason="Node.js 不可用")
def test_offline_state_reducer_js():
    script = Path(__file__).with_name("offline_state_test.js")
    result = subprocess.run(
        [shutil.which("node"), "--test", str(script)],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
