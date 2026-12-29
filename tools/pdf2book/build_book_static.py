from __future__ import annotations

import argparse
import html
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

from markdown_it import MarkdownIt

PAGE_ANCHOR_TOKEN_RE = re.compile(r"\[\[PAGE_ANCHOR:(\d+):(\d*)\]\]")


def _make_markdown_renderer() -> MarkdownIt:
    return MarkdownIt("commonmark", {"html": True}).enable("table")


def _slugify_section(title: str, seq: int) -> str:
    cleaned = re.sub(r"[^\w\u4e00-\u9fff-]+", "-", title.strip()).strip("-").lower()
    return f"sec-{seq:02d}-{cleaned[:32]}" if cleaned else f"sec-{seq:02d}"


def _is_redundant_chapter_opener_line(text: str, chapter_rule: dict[str, Any]) -> bool:
    norm = re.sub(r"\s+", "", text)
    ch_num = chapter_rule.get("chapterNumber")
    if ch_num is not None:
        if norm in {f"第{ch_num}章", f"CHAPTER{ch_num}", f"Chapter{ch_num}"}:
            return True
    rule_title_norm = re.sub(r"\s+", "", chapter_rule["title"])
    short_title = re.sub(r"^第\d+章\s*", "", chapter_rule["title"])
    short_norm = re.sub(r"\s+", "", short_title)
    if norm in {rule_title_norm, short_norm}:
        return True
    return False


def split_into_chapters(
    structured_book: dict[str, Any], chapter_rules: list[dict[str, Any]], book_output_dir: Path
) -> list[dict[str, Any]]:
    all_blocks = structured_book["blocks"]
    chapters: list[dict[str, Any]] = []

    for idx, rule in enumerate(chapter_rules):
        start_pdf = int(rule["startPdfPage"])
        end_pdf = int(rule["endPdfPage"])
        ch_id = rule["id"]

        raw_slice = [b for b in all_blocks if start_pdf <= int(b["pdfPage"]) <= end_pdf]
        filtered_blocks: list[dict[str, Any]] = []
        sections: list[dict[str, Any]] = []
        sec_seq = 0

        for b in raw_slice:
            # 过滤章首页与权威标题重复的散落大字块
            if int(b["pdfPage"]) == start_pdf and b["kind"] in {"paragraph", "heading"}:
                plain_txt = PAGE_ANCHOR_TOKEN_RE.sub("", b["text"]).strip()
                if _is_redundant_chapter_opener_line(plain_txt, rule):
                    continue
                if rule.get("englishTitle") and plain_txt.lower() == rule["englishTitle"].lower():
                    continue

            block_copy = dict(b)
            if block_copy["kind"] == "heading":
                # 章节内部的小节标题统一收敛为 h2 / h3，避免与章标题 h1 冲突
                orig_lvl = int(block_copy.get("level", 2))
                norm_lvl = 2 if orig_lvl <= 2 else 3
                # 若同一章内只有前言多篇序文，doc_title 设为 h2 小节
                block_copy["level"] = norm_lvl
                sec_seq += 1
                anchor_id = _slugify_section(block_copy["text"], sec_seq)
                block_copy["anchorId"] = anchor_id
                sections.append(
                    {
                        "id": anchor_id,
                        "title": block_copy["text"],
                        "level": norm_lvl,
                        "bookPage": block_copy.get("bookPage"),
                    }
                )
            filtered_blocks.append(block_copy)

        page_offset = int(structured_book.get("pageOffset", 0))
        start_book_page = (start_pdf - page_offset) if start_pdf > page_offset else None
        end_book_page = (end_pdf - page_offset) if end_pdf > page_offset else None

        chapters.append(
            {
                "id": ch_id,
                "index": idx,
                "chapterNumber": rule.get("chapterNumber"),
                "title": rule["title"],
                "englishTitle": rule.get("englishTitle", ""),
                "fileName": f"{ch_id}.html",
                "startPdfPage": start_pdf,
                "endPdfPage": end_pdf,
                "startBookPage": start_book_page,
                "endBookPage": end_book_page,
                "sections": sections,
                "blocks": filtered_blocks,
            }
        )

    for i, ch in enumerate(chapters):
        ch["prevChapter"] = (
            {"id": chapters[i - 1]["id"], "title": chapters[i - 1]["title"], "fileName": chapters[i - 1]["fileName"]}
            if i > 0
            else None
        )
        ch["nextChapter"] = (
            {"id": chapters[i + 1]["id"], "title": chapters[i + 1]["title"], "fileName": chapters[i + 1]["fileName"]}
            if i + 1 < len(chapters)
            else None
        )

    book_output_dir.mkdir(parents=True, exist_ok=True)
    book_json_payload = {
        "slug": structured_book["slug"],
        "metadata": structured_book["metadata"],
        "totalSourcePages": structured_book["totalSourcePages"],
        "chapters": [{k: v for k, v in ch.items() if k != "blocks"} for ch in chapters],
    }
    (book_output_dir / "book.json").write_text(
        json.dumps(book_json_payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    return chapters


def _replace_inline_page_anchors_html(rendered_html: str) -> str:
    def repl(match: re.Match[str]) -> str:
        pdf_p = match.group(1)
        book_p = match.group(2)
        if book_p:
            return f'<span class="book-page-anchor" id="p-{book_p}" data-book-page="{book_p}" data-pdf-page="{pdf_p}" title="原书第 {book_p} 页">P.{book_p}</span>'
        return f'<span class="book-page-anchor" id="pdf-p-{pdf_p}" data-pdf-page="{pdf_p}" title="扫描页 {pdf_p}">前.{pdf_p}</span>'

    return PAGE_ANCHOR_TOKEN_RE.sub(repl, rendered_html)


def _replace_inline_page_anchors_md(text: str) -> str:
    def repl(match: re.Match[str]) -> str:
        book_p = match.group(2)
        pdf_p = match.group(1)
        return f" `[P.{book_p}]` " if book_p else f" `[前.{pdf_p}]` "

    return PAGE_ANCHOR_TOKEN_RE.sub(repl, text)


def _build_sidebar_html(book_title: str, chapters: list[dict[str, Any]], active_id: str) -> str:
    items_html: list[str] = []
    overview_cls = ' class="active"' if active_id == "index" else ""
    items_html.append(f'<li><a href="./index.html"{overview_cls}>📖 导读与总目录</a></li>')
    for ch in chapters:
        cls = ' class="active"' if ch["id"] == active_id else ""
        page_hint = f' <small style="opacity:0.65">P.{ch["startBookPage"]}</small>' if ch["startBookPage"] else ""
        items_html.append(f'<li><a href="./{ch["fileName"]}"{cls}>{html.escape(ch["title"])}{page_hint}</a></li>')
    return (
        '<aside class="reader-sidebar" data-pagefind-ignore="all">\n'
        f'  <a class="sidebar-book-title" href="./index.html">{html.escape(book_title)}</a>\n'
        '  <ul class="toc-list">\n    ' + "\n    ".join(items_html) + "\n  </ul>\n</aside>"
    )


def _render_block_to_html(block: dict[str, Any], md: MarkdownIt) -> str:
    kind = block["kind"]
    if kind == "page_break":
        book_p = block.get("bookPage")
        pdf_p = block["pdfPage"]
        if book_p is not None:
            return f'<div style="margin:0.4em 0"><span class="book-page-anchor" id="p-{book_p}" data-book-page="{book_p}" data-pdf-page="{pdf_p}">P.{book_p}</span></div>'
        return f'<div style="margin:0.4em 0"><span class="book-page-anchor" id="pdf-p-{pdf_p}" data-pdf-page="{pdf_p}">前.{pdf_p}</span></div>'

    if kind == "heading":
        lvl = min(4, max(2, int(block.get("level", 2))))
        anchor_attr = f' id="{html.escape(block["anchorId"])}"' if block.get("anchorId") else ""
        inner = md.renderInline(block["text"])
        inner = _replace_inline_page_anchors_html(inner)
        return f"<h{lvl}{anchor_attr}>{inner}</h{lvl}>"

    if kind == "paragraph":
        rendered = md.render(block["text"]).strip()
        return _replace_inline_page_anchors_html(rendered)

    if kind == "footnote":
        inner = md.renderInline(block["text"])
        return f'<blockquote class="page-footnote"><p><small>{inner}</small></p></blockquote>'

    if kind == "list":
        li_parts = [f"<li>{_replace_inline_page_anchors_html(md.renderInline(it))}</li>" for it in block["items"]]
        return "<ul>\n" + "\n".join(li_parts) + "\n</ul>"

    if kind == "figure":
        cap_parts = []
        if block.get("caption"):
            cap_parts.append(html.escape(block["caption"]))
        if block.get("footnote"):
            cap_parts.append(f'<br/><small>{html.escape(block["footnote"])}</small>')
        figcaption = f"<figcaption>{''.join(cap_parts)}</figcaption>" if cap_parts else ""
        alt = html.escape(block.get("caption") or "书内插图")
        return (
            f'<figure class="book-figure">'
            f'<img src="{html.escape(block["relPath"])}" alt="{alt}" loading="lazy" decoding="async" data-zoomable="true" />'
            f"{figcaption}</figure>"
        )

    if kind == "table":
        cap_html = f'<p><strong>{html.escape(block["caption"])}</strong></p>' if block.get("caption") else ""
        fn_html = f'<p><small>{html.escape(block["footnote"])}</small></p>' if block.get("footnote") else ""
        return f'<div class="book-table-wrap">{cap_html}{block["html"]}{fn_html}</div>'

    if kind == "equation":
        return f'<pre class="book-equation"><code>{html.escape(block["latex"])}</code></pre>'

    if kind == "code":
        return f'<pre><code class="language-{html.escape(block.get("language", ""))}">{html.escape(block["code"])}</code></pre>'

    return ""


def render_chapter_pages(book_metadata: dict[str, Any], chapters: list[dict[str, Any]], book_output_dir: Path) -> None:
    md = _make_markdown_renderer()
    slug = book_metadata["slug"]
    book_title = book_metadata["title"]
    edition = book_metadata.get("edition", "")
    full_title = f"{book_title}（{edition}）" if edition else book_title

    # 1. 渲染本书 index.html 导读与完整章节目录页
    toc_cards: list[str] = []
    for ch in chapters:
        p_range = (
            f"原书 P.{ch['startBookPage']}–{ch['endBookPage']}"
            if ch["startBookPage"] is not None
            else f"前言扫描页 {ch['startPdfPage']}–{ch['endPdfPage']}"
        )
        sub_links = ""
        if ch["sections"]:
            sec_items = [
                f'<a href="./{ch["fileName"]}#{html.escape(s["id"])}" style="margin-right:12px;font-size:0.88em;color:var(--reader-muted);text-decoration:none;">· {html.escape(s["title"])}</a>'
                for s in ch["sections"]
            ]
            sub_links = f'<div style="margin-top:6px;line-height:1.7">{"".join(sec_items)}</div>'
        toc_cards.append(
            f'<div style="padding:14px 0;border-bottom:1px solid var(--reader-border)">'
            f'<div style="display:flex;justify-content:space-between;align-items:baseline;gap:12px">'
            f'<a href="./{ch["fileName"]}" style="font-size:1.06em;font-weight:600;color:var(--reader-heading);text-decoration:none">{html.escape(ch["title"])}</a>'
            f'<span style="font-size:0.82em;color:var(--reader-muted);white-space:nowrap">{p_range}</span>'
            f"</div>{sub_links}</div>"
        )

    authors_str = " / ".join(book_metadata.get("authors") or [])
    translators_str = " / ".join(book_metadata.get("translators") or [])
    first_ch_file = chapters[0]["fileName"] if chapters else "./index.html"

    index_sidebar = _build_sidebar_html(full_title, chapters, active_id="index")
    index_html = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex, nofollow" />
  <title>{html.escape(full_title)} · 在线阅读</title>
  <link rel="stylesheet" href="/reader/reader.css" />
  <script src="/reader/reader.js" defer></script>
</head>
<body>
  <div class="reader-layout">
    {index_sidebar}
    <main class="reader-main">
      <article class="chapter-article" data-pagefind-ignore="all" data-book-slug="{html.escape(slug)}" data-book-title="{html.escape(book_title)}" data-chapter-id="index" data-chapter-title="导读与目录">
        <div style="display:flex;gap:24px;align-items:flex-start;flex-wrap:wrap;margin-bottom:32px">
          <img src="./cover.webp" alt="{html.escape(full_title)} 封面" style="width:148px;border-radius:10px;border:1px solid var(--reader-border);box-shadow:0 6px 18px rgba(0,0,0,0.12)" />
          <div style="flex:1;min-width:240px">
            <h1 style="margin-bottom:0.4em;border-bottom:none;padding-bottom:0">{html.escape(full_title)}</h1>
            <p style="margin:0 0 8px;color:var(--reader-muted);font-size:0.92em">作者：{html.escape(authors_str)}<br/>译者：{html.escape(translators_str)}</p>
            <p style="margin:0 0 18px;font-size:0.93em">{html.escape(book_metadata.get("subtitle", ""))}</p>
            <div style="display:flex;gap:10px;flex-wrap:wrap">
              <a class="reader-btn" style="background:var(--reader-accent);color:#fff;border-color:var(--reader-accent)" href="./{first_ch_file}" data-nav-next="true">开始阅读正文 →</a>
              <a class="reader-btn" href="./full.md">AI 纯净全文 (full.md)</a>
              <a class="reader-btn" href="./llms.txt">AI 导航 (llms.txt)</a>
            </div>
          </div>
        </div>
        <h2>全书章节目录</h2>
        <div>
          {"".join(toc_cards)}
        </div>
      </article>
    </main>
  </div>
</body>
</html>
"""
    (book_output_dir / "index.html").write_text(index_html, encoding="utf-8")

    # 2. 渲染各章节静态 HTML
    for ch in chapters:
        sidebar = _build_sidebar_html(full_title, chapters, active_id=ch["id"])
        en_sub = (
            f'<p style="margin:-0.7em 0 1.6em;color:var(--reader-muted);font-style:italic">{html.escape(ch["englishTitle"])}</p>'
            if ch.get("englishTitle")
            else ""
        )
        body_parts = [_render_block_to_html(b, md) for b in ch["blocks"]]
        body_html = "\n        ".join(p for p in body_parts if p)

        prev_link = (
            f'<a class="pager-prev" href="./{ch["prevChapter"]["fileName"]}" data-nav-prev="true">'
            f'<span class="pager-label">← 上一章</span>'
            f'<span class="pager-title">{html.escape(ch["prevChapter"]["title"])}</span></a>'
            if ch["prevChapter"]
            else '<a class="pager-prev" href="./index.html" data-nav-prev="true"><span class="pager-label">← 返回</span><span class="pager-title">全书总目录</span></a>'
        )
        next_link = (
            f'<a class="pager-next" href="./{ch["nextChapter"]["fileName"]}" data-nav-next="true">'
            f'<span class="pager-label">下一章 →</span>'
            f'<span class="pager-title">{html.escape(ch["nextChapter"]["title"])}</span></a>'
            if ch["nextChapter"]
            else ""
        )

        chapter_doc = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex, nofollow" />
  <title>{html.escape(ch["title"])} · {html.escape(book_title)}</title>
  <link rel="stylesheet" href="/reader/reader.css" />
  <script src="/reader/reader.js" defer></script>
</head>
<body>
  <div class="reader-layout">
    {sidebar}
    <main class="reader-main">
      <article class="chapter-article" data-pagefind-body data-book-slug="{html.escape(slug)}" data-book-title="{html.escape(book_title)}" data-chapter-id="{html.escape(ch["id"])}" data-chapter-title="{html.escape(ch["title"])}">
        <h1>{html.escape(ch["title"])}</h1>
        {en_sub}
        {body_html}
      </article>
      <nav class="chapter-pager" data-pagefind-ignore="all" aria-label="章节翻页">
        {prev_link}
        {next_link}
      </nav>
    </main>
  </div>
</body>
</html>
"""
        (book_output_dir / ch["fileName"]).write_text(chapter_doc, encoding="utf-8")


def generate_ai_corpus(
    book_metadata: dict[str, Any],
    chapters: list[dict[str, Any]],
    book_output_dir: Path,
    public_url_prefix: str,
) -> None:
    prefix = public_url_prefix.rstrip("/")
    book_title = book_metadata["title"]
    edition = book_metadata.get("edition", "")
    full_title = f"{book_title}（{edition}）" if edition else book_title
    authors_str = ", ".join(book_metadata.get("authors") or [])
    translators_str = ", ".join(book_metadata.get("translators") or [])

    # 1. llms.txt
    llms_lines = [
        f"# {full_title}",
        "",
        f"> 作者：{authors_str} | 译者：{translators_str}。{book_metadata.get('subtitle', '')}",
        "",
        "## Full Corpus",
        "",
        f"- [全书完整纯净 Markdown (full.md)]({prefix}/full.md): 包含全书所有章节正文、表格、插图路径与原书印制页码 `[P.xx]` 标记，适合 AI 一次性或分段精读",
        "",
        "## Chapters",
        "",
    ]
    for ch in chapters:
        p_info = (
            f"原书 P.{ch['startBookPage']}–{ch['endBookPage']}"
            if ch["startBookPage"] is not None
            else f"前言扫描页 {ch['startPdfPage']}–{ch['endPdfPage']}"
        )
        llms_lines.append(f"- [{ch['title']}]({prefix}/{ch['fileName']}): {p_info}")
    (book_output_dir / "llms.txt").write_text("\n".join(llms_lines) + "\n", encoding="utf-8")

    # 2. full.md
    md_lines = [
        "---",
        f'title: "{full_title}"',
        f'authors: "{authors_str}"',
        f'translators: "{translators_str}"',
        f'edition: "{edition}"',
        "---",
        "",
        f"# {full_title}",
        "",
    ]
    for ch in chapters:
        md_lines.append(f"## {ch['title']}")
        if ch.get("englishTitle"):
            md_lines.append(f"*{ch['englishTitle']}*")
        md_lines.append("")

        for b in ch["blocks"]:
            kind = b["kind"]
            if kind == "page_break":
                bp = b.get("bookPage")
                md_lines.append(f"<!-- [P.{bp}] -->" if bp is not None else f"<!-- [前.{b['pdfPage']}] -->")
            elif kind == "heading":
                hashes = "#" * min(5, int(b.get("level", 2)) + 1)
                md_lines.append(f"{hashes} {_replace_inline_page_anchors_md(b['text']).strip()}")
                md_lines.append("")
            elif kind == "paragraph":
                md_lines.append(_replace_inline_page_anchors_md(b["text"]).strip())
                md_lines.append("")
            elif kind == "footnote":
                md_lines.append(f"> [页注] {b['text']}")
                md_lines.append("")
            elif kind == "list":
                for it in b["items"]:
                    md_lines.append(f"- {_replace_inline_page_anchors_md(it).strip()}")
                md_lines.append("")
            elif kind == "figure":
                cap = b.get("caption") or "插图"
                md_lines.append(f"![{cap}]({b['relPath']})")
                if b.get("footnote"):
                    md_lines.append(f"*{b['footnote']}*")
                md_lines.append("")
            elif kind == "table":
                if b.get("caption"):
                    md_lines.append(f"**{b['caption']}**")
                md_lines.append(b["html"])
                md_lines.append("")
            elif kind == "equation":
                md_lines.append(f"$$\n{b['latex']}\n$$")
                md_lines.append("")
            elif kind == "code":
                md_lines.append(f"```{b.get('language', '')}\n{b['code']}\n```")
                md_lines.append("")

    (book_output_dir / "full.md").write_text("\n".join(md_lines).strip() + "\n", encoding="utf-8")


def update_site_indexes(
    book_metadata: dict[str, Any],
    chapters: list[dict[str, Any]],
    total_source_pages: int,
    main_repo_root: Path,
    public_url_prefix: str,
) -> None:
    prefix = public_url_prefix.rstrip("/")
    slug = book_metadata["slug"]

    # 1. 更新 books/books.json
    books_json_path = main_repo_root / "books" / "books.json"
    existing: list[dict[str, Any]] = []
    if books_json_path.is_file():
        existing = json.loads(books_json_path.read_text(encoding="utf-8"))

    new_entry = {
        "slug": slug,
        "title": book_metadata["title"],
        "subtitle": book_metadata.get("subtitle", ""),
        "authors": book_metadata.get("authors") or [],
        "translators": book_metadata.get("translators") or [],
        "edition": book_metadata.get("edition", ""),
        "coverPath": f"{prefix}/cover.webp",
        "chapterCount": len(chapters),
        "sourcePageCount": total_source_pages,
        "entryPath": f"{prefix}/",
        "fullMarkdownPath": f"{prefix}/full.md",
        "llmsIndexPath": f"{prefix}/llms.txt",
    }

    replaced = False
    for i, item in enumerate(existing):
        if item.get("slug") == slug:
            existing[i] = new_entry
            replaced = True
            break
    if not replaced:
        existing.append(new_entry)

    books_json_path.write_text(json.dumps(existing, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # 2. 更新根路径 llms.txt
    root_llms_path = main_repo_root / "llms.txt"
    if root_llms_path.is_file():
        raw_llms = root_llms_path.read_text(encoding="utf-8")
        book_lines = []
        for entry in existing:
            ed = f"（{entry['edition']}）" if entry.get("edition") else ""
            book_lines.append(
                f"- [{entry['title']}{ed}]({entry['llmsIndexPath']}): 章节阅读入口 `{entry['entryPath']}` | [AI 纯净全文 Markdown]({entry['fullMarkdownPath']})"
            )
        block_body = "\n".join(book_lines) if book_lines else "- 暂无已入库书籍"
        start_tag = "<!-- BOOKS_INDEX_START -->"
        end_tag = "<!-- BOOKS_INDEX_END -->"
        if start_tag in raw_llms and end_tag in raw_llms:
            updated = re.sub(
                rf"{re.escape(start_tag)}.*?{re.escape(end_tag)}",
                f"{start_tag}\n{block_body}\n{end_tag}",
                raw_llms,
                flags=re.S,
            )
        else:
            updated = raw_llms.rstrip() + f"\n\n{start_tag}\n{block_body}\n{end_tag}\n"
        root_llms_path.write_text(updated, encoding="utf-8")


def build_book_search_index(book_output_dir: Path) -> None:
    search_dir = book_output_dir / "search"
    if search_dir.exists():
        shutil.rmtree(search_dir)

    npx_cmd = shutil.which("npx") or "npx"
    cmd = [npx_cmd, "--yes", "pagefind", "--site", str(book_output_dir), "--output-subdir", "search"]
    print("正在使用 Pagefind 构建中文全文搜索索引:", " ".join(cmd))
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        raise RuntimeError(f"Pagefind 构建失败 (exit={proc.returncode}):\n{proc.stdout}\n{proc.stderr}")
    print(proc.stdout.strip())


def main() -> int:
    parser = argparse.ArgumentParser(description="将清洗后的结构化书籍数据编译为自包含静态 HTML 书卷、Pagefind 中文检索索引及 AI 语料")
    parser.add_argument("--config", required=True, help="书籍配置 JSON 路径")
    parser.add_argument("--cache-dir", required=True, help="本书离线构建缓存目录")
    parser.add_argument("--main-repo-root", required=True, help="主站 gkec11.github.io 根目录")
    parser.add_argument("--book-output-dir", default="", help="静态书卷输出目录（默认 <main-repo-root>/books/<slug>）")
    parser.add_argument("--public-url-prefix", default="", help="线上访问 URL 前缀（默认 /books/<slug>，分卷仓可传 /books1/<slug>）")
    args = parser.parse_args()

    config = json.loads(Path(args.config).read_text(encoding="utf-8"))
    slug = config["slug"]
    cache_dir = Path(args.cache_dir).resolve()
    main_repo_root = Path(args.main_repo_root).resolve()
    book_output_dir = Path(args.book_output_dir).resolve() if args.book_output_dir else (main_repo_root / "books" / slug)
    public_url_prefix = args.public_url_prefix if args.public_url_prefix else f"/books/{slug}"

    structured_path = cache_dir / "structured_book.json"
    if not structured_path.is_file():
        print(f"错误: 未找到 {structured_path}，请先运行 parse_book_layout.py", file=sys.stderr)
        return 1

    structured_book = json.loads(structured_path.read_text(encoding="utf-8"))
    book_metadata = {**config["metadata"], "slug": slug}
    chapter_rules = config["chapterRules"]

    chapters = split_into_chapters(structured_book, chapter_rules, book_output_dir)
    render_chapter_pages(book_metadata, chapters, book_output_dir)
    generate_ai_corpus(book_metadata, chapters, book_output_dir, public_url_prefix)
    build_book_search_index(book_output_dir)
    update_site_indexes(
        book_metadata=book_metadata,
        chapters=chapters,
        total_source_pages=int(structured_book["totalSourcePages"]),
        main_repo_root=main_repo_root,
        public_url_prefix=public_url_prefix,
    )
    print(f"电子书静态编译完成: {book_output_dir} (URL 前缀: {public_url_prefix})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
