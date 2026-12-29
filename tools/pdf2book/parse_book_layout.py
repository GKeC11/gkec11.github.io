from __future__ import annotations

import argparse
import json
import math
import re
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path
from typing import Any

from PIL import Image

AUXILIARY_TYPES = {"header", "footer", "page_number", "aside_text"}
TERMINAL_PUNCTUATION = set("。！？；：”’!?.;:\"')）】]…")


def _inline_spans_to_markdown(spans: Any) -> str:
    if isinstance(spans, str):
        return spans
    if not isinstance(spans, list):
        return ""
    parts: list[str] = []
    for span in spans:
        if not isinstance(span, dict):
            continue
        stype = span.get("type")
        if stype == "text":
            text = span.get("content", "")
            styles = set(span.get("styles") or [])
            if "bold" in styles or "emphasis" in styles:
                text = f"**{text}**"
            if "italic" in styles:
                text = f"*{text}*"
            if "superscript" in styles:
                text = f"<sup>{text}</sup>"
            elif "subscript" in styles:
                text = f"<sub>{text}</sub>"
            parts.append(text)
        elif stype == "code_inline":
            parts.append(f"`{span.get('content', '')}`")
        elif stype == "equation_inline":
            eq = (span.get("content") or "").strip()
            sup_match = re.fullmatch(r"\^\{\s*(\[?\d+\]?|[*†‡a-zA-Z])\s*\}|\^(\d+|[*†‡])", eq)
            if sup_match:
                sup_val = sup_match.group(1) or sup_match.group(2)
                parts.append(f"<sup>{sup_val}</sup>")
            else:
                parts.append(f"${eq}$")
        elif stype == "hyperlink":
            label = _inline_spans_to_markdown(span.get("content") or [])
            url = span.get("url", "")
            parts.append(f"[{label}]({url})" if url else label)
    return "".join(parts)


def run_mineru_parse(pdf_path: Path, mineru_output_dir: Path, backend: str = "standard", force: bool = False) -> Path:
    mineru_output_dir.mkdir(parents=True, exist_ok=True)
    middle_json_path = mineru_output_dir / "middle_json.json"
    structured_path = mineru_output_dir / "structured_content.json"
    zip_path = mineru_output_dir / "mineru_bundle.zip"

    if not force and middle_json_path.is_file() and structured_path.is_file():
        print(f"复用已有 MinerU 解析缓存: {middle_json_path}")
        return middle_json_path

    tier = "standard" if backend in {"standard", "pipeline", "vlm"} else backend
    mineru_kit_exe = Path(sys.executable).parent / ("mineru-kit.exe" if sys.platform == "win32" else "mineru-kit")
    cmd = [
        str(mineru_kit_exe) if mineru_kit_exe.exists() else "mineru-kit",
        "parse",
        str(pdf_path),
        "-o",
        str(zip_path),
        "-f",
        "zip",
        "--ocr-mode",
        "ocr",
        "--tier",
        tier,
        "-v",
    ]
    print("正在调用 MinerU 解析全书:", " ".join(cmd))
    proc = subprocess.run(cmd)
    if proc.returncode != 0 or not zip_path.is_file():
        raise RuntimeError(f"MinerU 解析执行失败 (exit={proc.returncode})")

    with zipfile.ZipFile(zip_path, "r") as zf:
        zf.extractall(mineru_output_dir)

    if not middle_json_path.is_file():
        raise FileNotFoundError(f"MinerU 输出缺失 middle_json.json: {middle_json_path}")
    if not structured_path.is_file():
        raise FileNotFoundError(f"MinerU 输出缺失 structured_content.json: {structured_path}")
    return middle_json_path


def _is_in_decorative_margin(bbox: list[float] | None, layout_rules: dict[str, Any], is_rotated_page: bool) -> bool:
    if not bbox or len(bbox) != 4 or is_rotated_page:
        return False
    x0, y0, x1, y1 = bbox
    left_limit = float(layout_rules.get("leftMarginRatio", 0.17))
    right_limit = float(layout_rules.get("rightMarginRatio", 0.83))
    top_header_limit = float(layout_rules.get("topHeaderRatio", 0.088))
    if x1 <= left_limit or x0 >= right_limit:
        return True
    if y1 <= top_header_limit and (x1 - x0) < 0.35:
        return True
    return False


def _is_decorative_stamp_or_tiny_icon(block: dict[str, Any], layout_rules: dict[str, Any]) -> bool:
    btype = block.get("type")
    if btype not in {"image", "chart"}:
        return False
    bbox = block.get("bbox")
    if not bbox or len(bbox) != 4:
        for child in block.get("content") or []:
            if isinstance(child, dict) and child.get("bbox"):
                bbox = child["bbox"]
                break
    if not bbox or len(bbox) != 4:
        return False
    x0, y0, x1, y1 = bbox
    area = max(0.0, x1 - x0) * max(0.0, y1 - y0)
    min_area = float(layout_rules.get("minFigureAreaRatio", 0.006))
    if area < min_area:
        return True
    # 章首页左上角重复的“人月神话”方形印章装饰框
    has_caption = any(
        isinstance(c, dict) and c.get("type") in {"image_caption", "chart_caption"} and _inline_spans_to_markdown(c.get("content")).strip()
        for c in (block.get("content") or [])
    )
    if not has_caption and x0 < 0.16 and y0 < 0.18 and x1 < 0.32 and y1 < 0.26:
        return True
    return False


def filter_margin_decorations(middle_data: dict[str, Any], layout_rules: dict[str, Any]) -> list[dict[str, Any]]:
    skip_pdf_pages = set(layout_rules.get("skipPdfPages") or [])
    transforms = (middle_data.get("extensions") or {}).get("mineru_source_transforms") or {}
    cleaned_pages: list[dict[str, Any]] = []

    for page in middle_data.get("pages") or []:
        page_idx = int(page["page_idx"])
        pdf_page = page_idx + 1
        if pdf_page in skip_pdf_pages:
            continue
        transform = transforms.get(str(page_idx))
        is_rotated = transform is not None

        kept_blocks: list[dict[str, Any]] = []
        for block in page.get("blocks") or []:
            btype = block.get("type")
            if btype in AUXILIARY_TYPES:
                continue
            if btype == "index" and layout_rules.get("skipRawTocBlocks", True):
                continue
            bbox = block.get("bbox")
            if _is_in_decorative_margin(bbox, layout_rules, is_rotated):
                continue
            if _is_decorative_stamp_or_tiny_icon(block, layout_rules):
                continue

            # 兜底剔除偶发误识别为普通文本的边栏固定英文串
            if btype in {"text", "paragraph_title"}:
                plain = _inline_spans_to_markdown(block.get("content")).strip()
                if plain in {"THE Mythical Man-Month", "40周年中文纪念版", "人月神话", "CHAPTER"}:
                    if bbox and (bbox[1] < 0.22 or bbox[2] < 0.28 or bbox[0] > 0.75):
                        continue

            kept_blocks.append(block)

        cleaned_pages.append(
            {
                "pdfPage": pdf_page,
                "pageIdx": page_idx,
                "sourceTransform": transform,
                "blocks": kept_blocks,
            }
        )
    return cleaned_pages


def _apply_source_transform_to_pil(img: Image.Image, matrix: list[list[float]] | None) -> Image.Image:
    if not matrix:
        return img
    m00, m01 = round(matrix[0][0]), round(matrix[0][1])
    m10, m11 = round(matrix[1][0]), round(matrix[1][1])
    # x_src = y_up, y_src = 1 - x_up => upright 是原图顺时针旋转 90 度 (PIL ROTATE_270)
    if (m00, m01, m10, m11) == (0, 1, -1, 0):
        return img.transpose(Image.Transpose.ROTATE_270)
    # x_src = 1 - y_up, y_src = x_up => upright 是原图逆时针旋转 90 度 (PIL ROTATE_90)
    if (m00, m01, m10, m11) == (0, -1, 1, 0):
        return img.transpose(Image.Transpose.ROTATE_90)
    if (m00, m01, m10, m11) == (-1, 0, 0, -1):
        return img.transpose(Image.Transpose.ROTATE_180)
    return img


def export_cover_and_figures(
    cleaned_pages: list[dict[str, Any]],
    page_manifest: dict[str, Any],
    figures_dir: Path,
    cover_output_path: Path,
    mineru_output_dir: Path,
) -> None:
    pages_by_num = {int(p["pdfPage"]): p for p in page_manifest["pages"]}
    cover_output_path.parent.mkdir(parents=True, exist_ok=True)
    if figures_dir.exists():
        shutil.rmtree(figures_dir)
    figures_dir.mkdir(parents=True, exist_ok=True)

    # 1. 导出封面 WebP
    cover_src = Path(pages_by_num[1]["filePath"])
    with Image.open(cover_src) as cover_im:
        rgb = cover_im.convert("RGB")
        if rgb.width > 960:
            new_h = round(rgb.height * (960 / rgb.width))
            rgb = rgb.resize((960, new_h), Image.Resampling.LANCZOS)
        rgb.save(cover_output_path, format="WEBP", quality=88, method=6)

    # 2. 按无损原始母本裁切全部真实插图与图表
    for page_entry in cleaned_pages:
        pdf_page = page_entry["pdfPage"]
        manifest_page = pages_by_num.get(pdf_page)
        if not manifest_page:
            continue
        fig_seq = 0
        for block in page_entry["blocks"]:
            btype = block.get("type")
            if btype not in {"image", "chart"}:
                continue
            body_child = None
            captions: list[str] = []
            footnotes: list[str] = []
            for child in block.get("content") or []:
                if not isinstance(child, dict):
                    continue
                ctype = child.get("type")
                if ctype in {"image_body", "chart_body"}:
                    body_child = child
                elif ctype in {"image_caption", "chart_caption"}:
                    txt = _inline_spans_to_markdown(child.get("content")).strip()
                    if txt:
                        captions.append(txt)
                elif ctype in {"image_footnote", "chart_footnote"}:
                    txt = _inline_spans_to_markdown(child.get("content")).strip()
                    if txt:
                        footnotes.append(txt)

            crop_bbox = (body_child or {}).get("bbox") or block.get("bbox")
            fig_seq += 1
            fig_name = f"p{pdf_page:04d}-fig{fig_seq:02d}.webp"
            fig_dest = figures_dir / fig_name

            cropped_ok = False
            if crop_bbox and len(crop_bbox) == 4 and manifest_page["width"] > 10:
                with Image.open(manifest_page["filePath"]) as raw_im:
                    upright = _apply_source_transform_to_pil(raw_im.convert("RGB"), page_entry.get("sourceTransform"))
                    w, h = upright.size
                    pad_x = 18
                    pad_top = 18
                    pad_bottom = 28
                    left = max(0, math.floor(crop_bbox[0] * w) - pad_x)
                    top = max(0, math.floor(crop_bbox[1] * h) - pad_top)
                    right = min(w, math.ceil(crop_bbox[2] * w) + pad_x)
                    bottom = min(h, math.ceil(crop_bbox[3] * h) + pad_bottom)
                    if right - left >= 24 and bottom - top >= 24:
                        cropped = upright.crop((left, top, right, bottom))
                        max_dim = max(cropped.width, cropped.height)
                        if max_dim > 1080:
                            scale = 1080 / max_dim
                            cropped = cropped.resize(
                                (round(cropped.width * scale), round(cropped.height * scale)),
                                Image.Resampling.LANCZOS,
                            )
                        cropped.save(fig_dest, format="WEBP", quality=88, method=6)
                        cropped_ok = True

            if not cropped_ok and body_child and body_child.get("image_path"):
                fallback_img = mineru_output_dir / body_child["image_path"]
                if fallback_img.is_file():
                    shutil.copyfile(fallback_img, fig_dest)
                    cropped_ok = True

            if cropped_ok:
                block["_exportedFigure"] = {
                    "relPath": f"./figures/{fig_name}",
                    "caption": " ".join(captions),
                    "footnote": " ".join(footnotes),
                }


def _normalize_SingleBlock(block: dict[str, Any], pdf_page: int, book_page: int | None) -> dict[str, Any] | None:
    btype = block.get("type")
    if btype in {"doc_title", "paragraph_title"}:
        text = _inline_spans_to_markdown(block.get("content")).strip()
        if not text:
            return None
        return {
            "kind": "heading",
            "level": int(block.get("level") or (1 if btype == "doc_title" else 2)),
            "text": text,
            "pdfPage": pdf_page,
            "bookPage": book_page,
        }

    if btype in {"text", "ref_text"}:
        text = _inline_spans_to_markdown(block.get("content")).strip()
        if not text:
            return None
        bbox = block.get("bbox")
        right_edge = float(bbox[2]) if (bbox and len(bbox) == 4) else 0.0
        return {
            "kind": "paragraph",
            "text": text,
            "continuesPrev": bool(block.get("continues_prev")),
            "rightEdge": right_edge,
            "pdfPage": pdf_page,
            "bookPage": book_page,
        }

    if btype == "page_footnote":
        text = _inline_spans_to_markdown(block.get("content")).strip()
        if not text:
            return None
        return {
            "kind": "footnote",
            "text": text,
            "pdfPage": pdf_page,
            "bookPage": book_page,
        }

    if btype == "equation":
        latex = (block.get("content") or "").strip()
        if not latex:
            return None
        return {
            "kind": "equation",
            "latex": latex,
            "pdfPage": pdf_page,
            "bookPage": book_page,
        }

    if btype == "list":
        items: list[str] = []
        for child in block.get("content") or []:
            if isinstance(child, dict):
                if child.get("type") == "list":
                    for sub in child.get("content") or []:
                        t = _inline_spans_to_markdown(sub.get("content")).strip()
                        if t:
                            items.append(t)
                else:
                    t = _inline_spans_to_markdown(child.get("content")).strip()
                    if t:
                        items.append(t)
        if not items:
            return None
        return {
            "kind": "list",
            "items": items,
            "pdfPage": pdf_page,
            "bookPage": book_page,
        }

    if btype in {"image", "chart"}:
        fig = block.get("_exportedFigure")
        if not fig:
            return None
        return {
            "kind": "figure",
            "relPath": fig["relPath"],
            "caption": fig["caption"],
            "footnote": fig["footnote"],
            "pdfPage": pdf_page,
            "bookPage": book_page,
        }

    if btype == "table":
        html_table = ""
        captions: list[str] = []
        footnotes: list[str] = []
        for child in block.get("content") or []:
            if not isinstance(child, dict):
                continue
            ctype = child.get("type")
            if ctype == "table_body":
                html_table = (child.get("content") or "").strip()
            elif ctype == "table_caption":
                txt = _inline_spans_to_markdown(child.get("content")).strip()
                if txt:
                    captions.append(txt)
            elif ctype == "table_footnote":
                txt = _inline_spans_to_markdown(child.get("content")).strip()
                if txt:
                    footnotes.append(txt)
        if not html_table:
            return None
        return {
            "kind": "table",
            "html": html_table,
            "caption": " ".join(captions),
            "footnote": " ".join(footnotes),
            "pdfPage": pdf_page,
            "bookPage": book_page,
        }

    if btype == "code":
        code_text = ""
        lang = block.get("guess_lang") or ""
        for child in block.get("content") or []:
            if isinstance(child, dict) and child.get("type") in {"code_body", "algorithm_body"}:
                raw_c = child.get("content")
                code_text = _inline_spans_to_markdown(raw_c) if isinstance(raw_c, list) else (raw_c or "")
        if not code_text.strip():
            return None
        return {
            "kind": "code",
            "language": lang,
            "code": code_text,
            "pdfPage": pdf_page,
            "bookPage": book_page,
        }

    return None


def _should_join_without_space(left: str, right: str) -> bool:
    if not left or not right:
        return True
    last_ch = left[-1]
    first_ch = right[0]
    if last_ch.isascii() and last_ch.isalnum() and first_ch.isascii() and first_ch.isalnum():
        return False
    return True


def merge_cross_page_paragraphs(cleaned_pages: list[dict[str, Any]], page_offset: int) -> list[dict[str, Any]]:
    merged_items: list[dict[str, Any]] = []
    deferred_footnotes: list[dict[str, Any]] = []
    last_paragraph_idx: int | None = None
    last_paragraph_pdf_page: int | None = None

    for page_entry in cleaned_pages:
        pdf_page = int(page_entry["pdfPage"])
        book_page = (pdf_page - page_offset) if pdf_page > page_offset else None

        page_anchor_emitted = False
        first_content_on_page = True

        for raw_block in page_entry["blocks"]:
            item = _normalize_SingleBlock(raw_block, pdf_page, book_page)
            if item is None:
                continue

            if item["kind"] == "footnote":
                deferred_footnotes.append(item)
                continue

            if first_content_on_page and item["kind"] == "paragraph" and last_paragraph_idx is not None:
                prev_para = merged_items[last_paragraph_idx]
                prev_text = prev_para["text"].rstrip()
                Explicit_cont = item.get("continuesPrev", False)
                is_attribution = prev_text.startswith(("资料来源", "—", "——")) or bool(
                    re.search(r"</sup>\s*$", prev_text)
                )
                punct_cont = (
                    (last_paragraph_pdf_page is not None and pdf_page == last_paragraph_pdf_page + 1)
                    and bool(prev_text)
                    and (prev_text[-1] not in TERMINAL_PUNCTUATION)
                    and (not is_attribution)
                    and float(prev_para.get("rightEdge", 0.0)) >= 0.84
                    and len(prev_text) >= 18
                )
                if Explicit_cont or punct_cont:
                    sep = "" if _should_join_without_space(prev_text, item["text"]) else " "
                    marker = f"[[PAGE_ANCHOR:{pdf_page}:{book_page if book_page is not None else ''}]]"
                    if prev_text.endswith("-") and item["text"][:1].isascii() and item["text"][:1].islower():
                        prev_para["text"] = prev_text[:-1] + marker + item["text"]
                    else:
                        prev_para["text"] = prev_text + marker + sep + item["text"]
                    page_anchor_emitted = True
                    first_content_on_page = False
                    last_paragraph_pdf_page = pdf_page
                    continue

            if not page_anchor_emitted:
                merged_items.append(
                    {
                        "kind": "page_break",
                        "pdfPage": pdf_page,
                        "bookPage": book_page,
                    }
                )
                page_anchor_emitted = True

            first_content_on_page = False
            merged_items.append(item)
            if item["kind"] == "paragraph":
                last_paragraph_idx = len(merged_items) - 1
                last_paragraph_pdf_page = pdf_page
            elif item["kind"] in {"heading", "table", "list", "code"}:
                last_paragraph_idx = None

        # 将当页底部的页注排在当页正文块之后（跨页续接段落已在上面无阻断拼接）
        for fn in deferred_footnotes:
            if not page_anchor_emitted:
                merged_items.append({"kind": "page_break", "pdfPage": pdf_page, "bookPage": book_page})
                page_anchor_emitted = True
            merged_items.append(fn)
        deferred_footnotes.clear()

    return merged_items


def main() -> int:
    parser = argparse.ArgumentParser(description="调用 MinerU 解析扫描书籍并清洗边缘装饰、无损裁切插图、合并跨页段落")
    parser.add_argument("--config", required=True, help="书籍配置 JSON 路径")
    parser.add_argument("--cache-dir", required=True, help="本书构建缓存目录")
    parser.add_argument("--book-output-dir", required=True, help="静态电子书输出目录（用于存放 cover.webp 与 figures/）")
    parser.add_argument("--backend", default="standard", help="MinerU 解析档位（standard 或 basic）")
    parser.add_argument("--force", action="store_true", help="忽略已有 MinerU 缓存重新解析")
    args = parser.parse_args()

    config = json.loads(Path(args.config).read_text(encoding="utf-8"))
    cache_dir = Path(args.cache_dir).resolve()
    book_output_dir = Path(args.book_output_dir).resolve()
    pdf_path = Path(config["metadata"]["sourcePdfPath"]).resolve()

    manifest_path = cache_dir / "page_manifest.json"
    if not manifest_path.is_file():
        print(f"错误: 未找到拆图母本清单 {manifest_path}，请先运行 extract_pdf_images.py", file=sys.stderr)
        return 1
    page_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    mineru_dir = cache_dir / "mineru_out"
    middle_json_path = run_mineru_parse(pdf_path, mineru_dir, backend=args.backend, force=args.force)
    middle_data = json.loads(middle_json_path.read_text(encoding="utf-8"))

    layout_rules = config.get("layoutRules") or {}
    cleaned_pages = filter_margin_decorations(middle_data, layout_rules)
    export_cover_and_figures(
        cleaned_pages=cleaned_pages,
        page_manifest=page_manifest,
        figures_dir=book_output_dir / "figures",
        cover_output_path=book_output_dir / "cover.webp",
        mineru_output_dir=mineru_dir,
    )

    page_offset = int(layout_rules.get("pageOffset", 0))
    merged_blocks = merge_cross_page_paragraphs(cleaned_pages, page_offset=page_offset)

    structured_out = cache_dir / "structured_book.json"
    payload = {
        "slug": config["slug"],
        "metadata": config["metadata"],
        "totalSourcePages": page_manifest["totalPages"],
        "pageOffset": page_offset,
        "blocks": merged_blocks,
    }
    structured_out.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    fig_count = sum(1 for b in merged_blocks if b["kind"] == "figure")
    print(f"版面结构化清洗完成: 共 {len(merged_blocks)} 个语义块, 导出 {fig_count} 张真实插图 -> {structured_out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
