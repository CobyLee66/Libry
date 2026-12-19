"""首屏与 CSP 的结构回归检查。"""

import re
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STATIC_DIR = ROOT / "libry" / "static"


class PageStructure(HTMLParser):
    def __init__(self):
        super().__init__()
        self.scripts = []
        self.app_attrs = None

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        if tag == "script":
            self.scripts.append(values)
        if tag == "div" and values.get("id") == "app":
            self.app_attrs = values


def parse_index():
    parser = PageStructure()
    parser.feed((STATIC_DIR / "index.html").read_text(encoding="utf-8"))
    return parser


def test_uncompiled_vue_template_is_cloaked():
    page = parse_index()
    assert page.app_attrs is not None
    assert "v-cloak" in page.app_attrs
    css = (STATIC_DIR / "style.css").read_text(encoding="utf-8")
    assert re.search(r"\[v-cloak\]\s*\{\s*display:\s*none\s*!important;", css)


def test_all_scripts_are_external_for_strict_csp():
    page = parse_index()
    assert page.scripts
    assert all(script.get("src") for script in page.scripts), "index.html 不得含内联脚本"

    sources = [script["src"] for script in page.scripts]
    assert sources[0] == "boot.js"
    assert sources[-1] == "sw-register.js"
    assert sources.index("export.js") < sources.index("app.js?v=20260903")
    assert sources.index("sw-register.js") > sources.index("app.js?v=20260903")
    for name in ("boot.js", "export.js", "sw-register.js"):
        assert (STATIC_DIR / name).is_file()
    assert (STATIC_DIR / "vendor" / "mathjax-tex-svg.js").is_file()
    assert (STATIC_DIR / "vendor" / "mathjax-LICENSE.txt").is_file()


def test_caddy_compresses_large_static_assets():
    caddyfile = (ROOT / "deploy" / "Caddyfile").read_text(encoding="utf-8")
    assert re.search(r"^\s*encode\s+zstd\s+gzip\s*$", caddyfile, re.MULTILINE)


def test_math_renderer_is_precached_for_offline_documents():
    sw = (STATIC_DIR / "sw.js").read_text(encoding="utf-8")
    assert "refs.add('/vendor/mathjax-tex-svg.js')" in sw


def test_mobile_doc_actions_keep_screen_margins():
    css = (STATIC_DIR / "style.css").read_text(encoding="utf-8")
    match = re.search(r"\.doc-page \.topbar-actions\s*\{([^}]*)\}", css)
    assert match
    declarations = match.group(1)
    assert re.search(r"\bleft:\s*0(?:px)?\b", declarations)
    assert re.search(r"\bright:\s*0(?:px)?\b", declarations)
    assert re.search(r"\bwidth:\s*auto\b", declarations)
    assert re.search(r"\bpadding:\s*8px\s+10px\b", declarations)
