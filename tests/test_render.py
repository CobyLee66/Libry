"""渲染管线回归测试：链接降级、图片保留、TeX 公式标记与白名单消毒。"""
from pathlib import Path

from libry.server.render import build_link_map, render_document


def _make_doc(tmp_path: Path, body: str) -> Path:
    kb_root = tmp_path
    md = kb_root / "wiki" / "concepts" / "demo.md"
    md.parent.mkdir(parents=True)
    md.write_text(body, encoding="utf-8")
    return md


def test_markdown_image_to_raw_assets_is_preserved(tmp_path):
    """![alt](../raw/assets/x.png) 必须保留 img 标签：站内素材走 /raw/assets 路由显示。"""
    md = _make_doc(tmp_path, "# 标题\n\n![测试图](../raw/assets/test.png)\n")
    html = render_document(md, {}, tmp_path, set())
    assert '<img alt="测试图" src="../raw/assets/test.png">' in html


def test_markdown_link_to_raw_is_downgraded(tmp_path):
    """普通链接指向 raw/ 文本源仍降级为纯文本（raw 文本不对外暴露）。"""
    md = _make_doc(tmp_path, "# 标题\n\n[本地存档](../raw/source.txt)\n")
    html = render_document(md, {}, tmp_path, set())
    assert "raw" not in html
    assert "本地存档" in html


def test_wikilink_still_converted_after_lookbehind_fix(tmp_path):
    """图片负向断言不得影响 wikilink 与普通站内链接的改写。"""
    docs = [{"file": "wiki/sources/foo.md", "title": "Foo", "tags": []}]
    link_map = build_link_map(docs)
    md = _make_doc(tmp_path, "# 标题\n\n见 [[Foo]] 与 [外部](https://example.com)。\n")
    html = render_document(md, link_map, tmp_path, {"wiki/sources/foo.md"})
    assert 'href="#/doc/wiki/sources/foo.md"' in html  # quote() 默认保留斜杠（现有行为）
    assert 'href="https://example.com"' in html


def test_bare_url_is_autolinked(tmp_path):
    """正文里裸写的网址必须渲染成可点击的链接（含 query、fragment 与中文标点边界）。"""
    md = _make_doc(
        tmp_path,
        "# 标题\n\n"
        "入口：https://www.douban.com/group/29070/ （小组）\n\n"
        "视频：https://www.bilibili.com/video/BV1dThvzWEXU#reply274765948256\n\n"
        "带参数：https://example.com/a?x=1&y=2。\n",
    )
    html = render_document(md, {}, tmp_path, set())
    assert 'href="https://www.douban.com/group/29070/"' in html
    assert 'href="https://www.bilibili.com/video/BV1dThvzWEXU#reply274765948256"' in html
    assert 'href="https://example.com/a?x=1&amp;y=2"' in html
    # 中文标点不能被吸进链接
    assert "</a>。</p>" in html


def test_bare_url_in_inline_code_is_not_autolinked(tmp_path):
    """行内代码里的网址是示例文本，不应变成链接。"""
    md = _make_doc(tmp_path, "# 标题\n\n`https://example.com/code`\n")
    html = render_document(md, {}, tmp_path, set())
    assert '<a ' not in html
    assert "<code>https://example.com/code</code>" in html


def test_tex_math_uses_generic_markup_without_scripts(tmp_path):
    """行内/块级公式供 MathJax 消费，消毒后保留 class，但不引入 script 标签。"""
    md = _make_doc(
        tmp_path,
        "# 公式\n\n行内 \\(x^2+y^2=z^2\\)。\n\n\\[\n\\frac{a}{b}\n\\]\n\n`\\(not_math\\)`\n",
    )
    html = render_document(md, {}, tmp_path, set())
    assert '<span class="arithmatex">\\(x^2+y^2=z^2\\)</span>' in html
    assert '<div class="arithmatex">\\[\n\\frac{a}{b}\n\\]</div>' in html
    assert "<code>\\(not_math\\)</code>" in html
    assert "<script" not in html


def test_dollar_math_does_not_capture_currency(tmp_path):
    md = _make_doc(tmp_path, "# 公式\n\n行内 $E=mc^2$。\n\n价格 $100 与 $200。\n")
    html = render_document(md, {}, tmp_path, set())
    assert '<span class="arithmatex">\\(E=mc^2\\)</span>' in html
    assert "价格 $100 与 $200。" in html
