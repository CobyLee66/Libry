"""客户端 HTML 导出命令的远程 ACL 回归检查。"""
import json
import re
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TAURI_DIR = ROOT / "clients" / "shell" / "src-tauri"


def test_remote_export_has_only_dedicated_permission():
    config = json.loads((TAURI_DIR / "tauri.conf.json").read_text(encoding="utf-8"))
    capability = next(
        item for item in config["app"]["security"]["capabilities"] if item["identifier"] == "html-export"
    )
    assert capability["permissions"] == ["allow-html-export"]
    assert capability["remote"]["urls"]

    permission = tomllib.loads((TAURI_DIR / "permissions" / "html-export.toml").read_text(encoding="utf-8"))
    assert permission["permission"][0]["commands"]["allow"] == ["export_html"]
    assert all(not item.startswith(("dialog:", "fs:")) for item in capability["permissions"])

    build = (TAURI_DIR / "build.rs").read_text(encoding="utf-8")
    assert re.search(r'AppManifest::new\(\)\s*\.commands\(&\["export_html"\]\)', build)
