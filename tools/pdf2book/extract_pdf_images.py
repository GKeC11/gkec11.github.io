from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import struct
import subprocess
import sys
import zlib
from pathlib import Path


def _build_object_index(pdf_bytes: bytes) -> dict[int, tuple[int, int]]:
    obj_starts: list[tuple[int, int]] = []
    for match in re.finditer(rb"(?:^|[\r\n])\s*(\d+)\s+0\s+obj\b", pdf_bytes):
        obj_id = int(match.group(1))
        obj_starts.append((obj_id, match.end()))

    index: dict[int, tuple[int, int]] = {}
    for i, (obj_id, body_start) in enumerate(obj_starts):
        search_limit = obj_starts[i + 1][1] if i + 1 < len(obj_starts) else len(pdf_bytes)
        endobj_pos = pdf_bytes.find(b"endobj", body_start, search_limit)
        if endobj_pos == -1:
            endobj_pos = pdf_bytes.find(b"endobj", body_start)
        if endobj_pos != -1:
            index[obj_id] = (body_start, endobj_pos)
    return index


def _get_object_header(pdf_bytes: bytes, obj_index: dict[int, tuple[int, int]], obj_id: int) -> bytes:
    if obj_id not in obj_index:
        raise ValueError(f"PDF 对象 {obj_id} 0 obj 不存在")
    start, end = obj_index[obj_id]
    raw = pdf_bytes[start:end]
    stream_pos = raw.find(b"stream")
    if stream_pos != -1:
        return raw[:stream_pos]
    return raw


def _resolve_int_value(
    pdf_bytes: bytes, obj_index: dict[int, tuple[int, int]], header: bytes, key: bytes
) -> int | None:
    ref_match = re.search(key + rb"\s+(\d+)\s+0\s+R\b", header)
    if ref_match:
        ref_id = int(ref_match.group(1))
        ref_body = _get_object_header(pdf_bytes, obj_index, ref_id).strip()
        num_match = re.search(rb"(\d+)", ref_body)
        return int(num_match.group(1)) if num_match else None
    direct_match = re.search(key + rb"\s+(\d+)\b", header)
    return int(direct_match.group(1)) if direct_match else None


def parse_pdf_page_order(pdf_bytes: bytes) -> list[int]:
    obj_index = _build_object_index(pdf_bytes)

    root_id: int | None = None
    tail = pdf_bytes[-65536:]
    root_match = re.search(rb"/Root\s+(\d+)\s+0\s+R\b", tail)
    if root_match:
        root_id = int(root_match.group(1))
    else:
        for oid in obj_index:
            hdr = _get_object_header(pdf_bytes, obj_index, oid)
            if re.search(rb"/Type\s*/Catalog\b", hdr):
                root_id = oid
                break

    if root_id is None:
        raise ValueError("无法在 PDF 中定位 /Catalog 根对象")

    catalog_hdr = _get_object_header(pdf_bytes, obj_index, root_id)
    pages_match = re.search(rb"/Pages\s+(\d+)\s+0\s+R\b", catalog_hdr)
    if not pages_match:
        raise ValueError("无法在 /Catalog 中定位 /Pages 对象引用")
    root_pages_id = int(pages_match.group(1))
    root_pages_hdr = _get_object_header(pdf_bytes, obj_index, root_pages_id)
    expected_count = _resolve_int_value(pdf_bytes, obj_index, root_pages_hdr, rb"/Count")

    ordered_pages: list[int] = []
    visited: set[int] = set()

    def walk(node_id: int) -> None:
        if node_id in visited:
            return
        visited.add(node_id)
        hdr = _get_object_header(pdf_bytes, obj_index, node_id)
        if re.search(rb"/Type\s*/Pages\b", hdr):
            kids_match = re.search(rb"/Kids\s*\[([^\]]+)\]", hdr, re.S)
            if not kids_match:
                raise ValueError(f"/Pages 节点 {node_id} 缺少 /Kids 列表")
            for kid_str in re.findall(rb"(\d+)\s+0\s+R\b", kids_match.group(1)):
                walk(int(kid_str))
        elif re.search(rb"/Type\s*/Page\b", hdr):
            ordered_pages.append(node_id)

    walk(root_pages_id)

    if expected_count is not None and len(ordered_pages) != expected_count:
        raise ValueError(f"解析得到的页数 ({len(ordered_pages)}) 与 PDF /Count ({expected_count}) 不一致")
    if not ordered_pages:
        raise ValueError("未在 PDF 中解析到任何 /Page 对象")
    return ordered_pages


def _read_png_dimensions(png_path: Path) -> tuple[int, int]:
    with png_path.open("rb") as f:
        sig = f.read(24)
    if len(sig) >= 24 and sig[:8] == b"\x89PNG\r\n\x1a\n":
        w, h = struct.unpack(">II", sig[16:24])
        return int(w), int(h)
    return 0, 0


def _extract_stream_bytes(
    pdf_bytes: bytes, obj_index: dict[int, tuple[int, int]], obj_id: int, exact_length: int | None
) -> bytes:
    start, end = obj_index[obj_id]
    raw = pdf_bytes[start:end]
    m = re.search(rb"stream(?:\r\n|\n)", raw)
    if not m:
        raise ValueError(f"图像对象 {obj_id} 不含 stream 数据块")
    stream_offset = start + m.end()
    if exact_length is not None and exact_length > 0:
        return pdf_bytes[stream_offset : stream_offset + exact_length]
    endstream_pos = pdf_bytes.find(b"endstream", stream_offset, end)
    if endstream_pos == -1:
        raise ValueError(f"图像对象 {obj_id} 缺少 endstream 结束标记")
    chunk = pdf_bytes[stream_offset:endstream_pos]
    if chunk.endswith(b"\r\n"):
        return chunk[:-2]
    if chunk.endswith(b"\n") or chunk.endswith(b"\r"):
        return chunk[:-1]
    return chunk


def extract_page_images(pdf_path: Path, raw_pages_dir: Path) -> list[dict]:
    pdf_bytes = pdf_path.read_bytes()
    obj_index = _build_object_index(pdf_bytes)
    page_ids = parse_pdf_page_order(pdf_bytes)
    raw_pages_dir.mkdir(parents=True, exist_ok=True)

    manifest_entries: list[dict] = []

    for idx, page_obj_id in enumerate(page_ids):
        pdf_page = idx + 1
        page_hdr = _get_object_header(pdf_bytes, obj_index, page_obj_id)

        xobj_section = b""
        inline_xobj = re.search(rb"/XObject\s*<<([^>]+)>>", page_hdr, re.S)
        if inline_xobj:
            xobj_section = inline_xobj.group(1)
        else:
            ref_xobj = re.search(rb"/XObject\s+(\d+)\s+0\s+R\b", page_hdr)
            if ref_xobj:
                xobj_section = _get_object_header(pdf_bytes, obj_index, int(ref_xobj.group(1)))

        candidate_refs = [int(x) for x in re.findall(rb"/\w+\s+(\d+)\s+0\s+R\b", xobj_section)]
        best_img: tuple[int, int, int, bytes] | None = None
        for cand_id in candidate_refs:
            if cand_id not in obj_index:
                continue
            cand_hdr = _get_object_header(pdf_bytes, obj_index, cand_id)
            if not re.search(rb"/Subtype\s*/Image\b", cand_hdr):
                continue
            w = _resolve_int_value(pdf_bytes, obj_index, cand_hdr, rb"/Width") or 0
            h = _resolve_int_value(pdf_bytes, obj_index, cand_hdr, rb"/Height") or 0
            if best_img is None or (w * h) > (best_img[1] * best_img[2]):
                best_img = (cand_id, w, h, cand_hdr)

        if best_img is not None and b"/DCTDecode" in best_img[3]:
            img_id, width, height, img_hdr = best_img
            exact_len = _resolve_int_value(pdf_bytes, obj_index, img_hdr, rb"/Length")
            stream_data = _extract_stream_bytes(pdf_bytes, obj_index, img_id, exact_len)
            if b"/FlateDecode" in img_hdr and img_hdr.find(b"/FlateDecode") < img_hdr.find(b"/DCTDecode"):
                stream_data = zlib.decompress(stream_data)

            out_file = raw_pages_dir / f"pdf_p{pdf_page:04d}.jpg"
            out_file.write_bytes(stream_data)
            digest = hashlib.sha256(stream_data).hexdigest()
            manifest_entries.append(
                {
                    "pdfPage": pdf_page,
                    "fileName": out_file.name,
                    "filePath": str(out_file.resolve()),
                    "format": "jpeg",
                    "width": width,
                    "height": height,
                    "byteLength": len(stream_data),
                    "sha256": digest,
                }
            )
        else:
            out_file = raw_pages_dir / f"pdf_p{pdf_page:04d}.png"
            cmd = ["magick", "-density", "300", f"{pdf_path}[{idx}]", str(out_file)]
            proc = subprocess.run(cmd, capture_output=True, text=True)
            if proc.returncode != 0 or not out_file.exists():
                raise RuntimeError(f"第 {pdf_page} 页回退调用 magick 渲染失败: {proc.stderr.strip()}")
            png_bytes = out_file.read_bytes()
            width, height = _read_png_dimensions(out_file)
            digest = hashlib.sha256(png_bytes).hexdigest()
            manifest_entries.append(
                {
                    "pdfPage": pdf_page,
                    "fileName": out_file.name,
                    "filePath": str(out_file.resolve()),
                    "format": "png",
                    "width": width,
                    "height": height,
                    "byteLength": len(png_bytes),
                    "sha256": digest,
                }
            )

    return manifest_entries


def write_page_manifest(manifest_entries: list[dict], manifest_path: Path) -> None:
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "totalPages": len(manifest_entries),
        "pages": manifest_entries,
    }
    manifest_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser(description="从扫描版 PDF 按真实页序零重编码提取原始页面图像")
    parser.add_argument("--pdf", required=True, help="源 PDF 文件路径")
    parser.add_argument("--cache-dir", required=True, help="本书离线构建缓存目录（如 build_cache/mythical-man-month）")
    args = parser.parse_args()

    pdf_path = Path(args.pdf).resolve()
    if not pdf_path.is_file():
        print(f"错误: 源 PDF 文件不存在: {pdf_path}", file=sys.stderr)
        return 1

    cache_dir = Path(args.cache_dir).resolve()
    raw_pages_dir = cache_dir / "raw_pages"
    manifest_path = cache_dir / "page_manifest.json"

    try:
        entries = extract_page_images(pdf_path, raw_pages_dir)
        write_page_manifest(entries, manifest_path)
        total_mb = sum(e["byteLength"] for e in entries) / (1024 * 1024)
        print(f"提取完成: 共 {len(entries)} 页 ({total_mb:.2f} MB) -> {manifest_path}")
        return 0
    except Exception as exc:
        print(f"提取失败: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
