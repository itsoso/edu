"""纯净 A4 错题重做卷 PDF 生成器（纯 Pillow 实现，零额外系统依赖）.

设计原则：
- 仅排版「未掌握且高优先级（按 FIRe / 跨年级前驱漏洞排序）」的原题纯净图或纯题干；
- 绝不印刷任何参考答案、旧草稿笔迹或解析步骤，并留出充足纸面演算留白；
- 150 DPI A4 规格（1240 × 1754 px），每页最多 2 题，支持黑白省墨激光/喷墨打印机直接输出。
"""
from __future__ import annotations

import io
import re
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFont, ImageOps

_SUBSCRIPT_MAP = str.maketrans("0123456789+-", "₀₁₂₃₄₅₆₇₈₉₊₋")
_SUPERSCRIPT_MAP = str.maketrans("0123456789+-n", "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻ⁿ")
_LATEX_SYMBOL_SUBS: tuple[tuple[str, str], ...] = (
    (r"\\triangle\b", "△"),
    (r"\\angle\b", "∠"),
    (r"\\perp\b", "⊥"),
    (r"\\parallel\b", "∥"),
    (r"\\cong\b", "≌"),
    (r"\\sim\b", "∽"),
    (r"\\leq?\b", "≤"),
    (r"\\geq?\b", "≥"),
    (r"\\neq?\b", "≠"),
    (r"\\approx\b", "≈"),
    (r"\\pm\b", "±"),
    (r"\\times\b", "×"),
    (r"\\div\b", "÷"),
    (r"\\cdot\b", "·"),
    (r"\\pi\b", "π"),
    (r"\\alpha\b", "α"),
    (r"\\beta\b", "β"),
    (r"\\theta\b", "θ"),
    (r"\\Omega\b", "Ω"),
    (r"\\omega\b", "ω"),
    (r"\\rho\b", "ρ"),
    (r"\\Delta\b", "Δ"),
    (r"\\uparrow\b", "↑"),
    (r"\\downarrow\b", "↓"),
    (r"\\rightleftharpoons\b", "⇌"),
    (r"\\leftrightarrow\b|\\Leftrightarrow\b", "⇔"),
    (r"\\Rightarrow\b", "⇒"),
    (r"\\rightarrow\b|\\to\b", "→"),
    (r"\\because\b", "∵"),
    (r"\\therefore\b", "∴"),
    (r"\^\s*\{\\circ\}|\^\\circ|\\circ\b", "°"),
    (r"\\mathbf\{([^{}]+)\}", r"\1"),
    (r"\\mathrm\{([^{}]+)\}", r"\1"),
    (r"\\text\{([^{}]+)\}", r"\1"),
    (r"\\left|\\right", ""),
)


def _find_matching_brace(s: str, open_idx: int) -> int:
    if open_idx >= len(s) or s[open_idx] != "{":
        return -1
    depth = 0
    i = open_idx
    while i < len(s):
        if s[i] == "\\" and i + 1 < len(s):
            i += 2
            continue
        if s[i] == "{":
            depth += 1
        elif s[i] == "}":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def _format_chem_token_for_print(tok: str) -> str:
    if not tok:
        return tok
    if tok in ("^", "↑"):
        return "↑"
    if tok in ("v", "↓"):
        return "↓"
    if tok in ("+", "=", "→", "⇌", ",", ";") or tok.startswith("→("):
        return tok

    t = tok
    suffix = ""
    if t.endswith(("↑", "↓")):
        suffix = t[-1]
        t = t[:-1]
    elif len(t) > 1 and t.endswith("^"):
        suffix = "↑"
        t = t[:-1]

    coeff_m = re.match(r"^(\d+)(.+)$", t)
    coeff = coeff_m.group(1) if coeff_m else ""
    body = coeff_m.group(2) if coeff_m else t

    charge = ""
    caret_m = re.match(r"^(.+?)\^\{?([0-9]*[+-])\}?$", body)
    if caret_m:
        body = caret_m.group(1)
        charge = caret_m.group(2).translate(_SUPERSCRIPT_MAP)
    else:
        plain_m = re.match(r"^([A-Za-z][A-Za-z0-9()]*?)(\d*[+-])$", body)
        if plain_m and re.search(r"[A-Za-z)]$", plain_m.group(1)):
            body = plain_m.group(1)
            charge = plain_m.group(2).translate(_SUPERSCRIPT_MAP)

    if not body or not re.search(r"[A-Za-z]", body):
        return tok

    body = re.sub(
        r"([A-Za-z()])(\d+)",
        lambda m: m.group(1) + m.group(2).translate(_SUBSCRIPT_MAP),
        body,
    )
    return f"{coeff}{body}{charge}{suffix}"


def _expand_chem_ce_for_print(text: str) -> str:
    if r"\ce{" not in text:
        return text
    out: list[str] = []
    i = 0
    while i < len(text):
        idx = text.find(r"\ce{", i)
        if idx < 0:
            out.append(text[i:])
            break
        out.append(text[i:idx])
        open_idx = idx + 3
        close_idx = _find_matching_brace(text, open_idx)
        if close_idx < 0:
            out.append(text[idx:])
            break
        inner = text[open_idx + 1 : close_idx].strip()

        def _repl_cond(m: re.Match[str]) -> str:
            cond = m.group(1).strip()
            if cond in (r"\Delta", "Δ", "△"):
                return " →(Δ) "
            return f" →({cond}) "

        inner = re.sub(r"->\[([^\]]*)\]", _repl_cond, inner)
        inner = inner.replace("<=>", " ⇌ ")
        inner = inner.replace("->", " → ")
        inner = re.sub(r"([A-Za-z0-9)])\+(?=[A-Z(\d])", r"\1 + ", inner)
        inner = re.sub(r"(\s+)\+(\s+)", " + ", inner)

        tokens = [_format_chem_token_for_print(tok) for tok in inner.split() if tok]
        joined = " ".join(tokens)
        joined = re.sub(r"\s+([↑↓])", r"\1", joined)
        out.append(joined)
        i = close_idx + 1
    return "".join(out)


def format_latex_for_print(text: str) -> str:
    """将题干中的常见初三数学/科学 LaTeX 与 \\ce{...} 表达转换为清晰可打印的 Unicode 文本."""
    if not text:
        return ""
    s = _expand_chem_ce_for_print(str(text))
    # 去掉 $ / $$ / \( / \) / \[ / \] 定界符
    s = re.sub(r"\$\$?", "", s)
    s = s.replace(r"\(", "").replace(r"\)", "").replace(r"\[", "").replace(r"\]", "")
    # 展开 \xrightarrow{...} 条件箭头
    s = re.sub(
        r"\\xrightarrow\{([^{}]*)\}",
        lambda m: "→(Δ)" if m.group(1).strip() in (r"\Delta", "Δ") else f"→({m.group(1).strip()})",
        s,
    )
    # 展开简单分数与根号（含 \dfrac / \tfrac 与 n 次根号，支持最多两层）
    for _ in range(2):
        s = re.sub(r"\\[dt]?frac\{([^{}]+)\}\{([^{}]+)\}", r"(\1)/(\2)", s)
        s = re.sub(
            r"\\sqrt\[([0-9n]{1,2})\]\{([^{}]+)\}",
            lambda m: f"{m.group(1).translate(_SUPERSCRIPT_MAP)}√({m.group(2)})",
            s,
        )
        s = re.sub(r"\\sqrt\{([^{}]+)\}", r"√(\1)", s)
    for pat, repl in _LATEX_SYMBOL_SUBS:
        s = re.sub(pat, repl, s)
    # 转换简单数字/正负号上标（如 x^2, m^3, 10^6, SO_4^{2-}）
    s = re.sub(
        r"\^\{([0-9+\-n]{1,4})\}",
        lambda m: m.group(1).translate(_SUPERSCRIPT_MAP),
        s,
    )
    s = re.sub(
        r"\^([0-9n])",
        lambda m: m.group(1).translate(_SUPERSCRIPT_MAP),
        s,
    )
    # 转换常见化学脚标与数列下标（如 H_2O, CO_2, CaCO_3, a_1）
    s = re.sub(
        r"_\{([0-9+\-]{1,4})\}",
        lambda m: m.group(1).translate(_SUBSCRIPT_MAP),
        s,
    )
    s = re.sub(
        r"_([0-9])",
        lambda m: m.group(1).translate(_SUBSCRIPT_MAP),
        s,
    )
    s = re.sub(r"([△Δ∠])\s+(?=[A-Z])", r"\1", s)
    s = re.sub(r"[ \t]{2,}", " ", s)
    return s.strip()

A4_W = 1240
A4_H = 1754
MARGIN_X = 72
MARGIN_TOP = 64
MARGIN_BOTTOM = 64

_FONT_CANDIDATES = (
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
)

_BOLD_FONT_CANDIDATES = (
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc",
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
)


def _load_font(size: int, bold: bool = False) -> ImageFont.ImageFont:
    paths = _BOLD_FONT_CANDIDATES if bold else _FONT_CANDIDATES
    for fp in paths:
        if Path(fp).is_file():
            try:
                return ImageFont.truetype(fp, size=size)
            except Exception:
                continue
    return ImageFont.load_default()


def _wrap_text(draw: ImageDraw.ImageDraw, text: str, font: ImageFont.ImageFont, max_w: int) -> list[str]:
    lines: list[str] = []
    for para in (text or "").splitlines():
        para = para.strip()
        if not para:
            continue
        cur = ""
        for ch in para:
            cand = cur + ch
            bbox = draw.textbbox((0, 0), cand, font=font)
            if (bbox[2] - bbox[0]) > max_w and cur:
                lines.append(cur)
                cur = ch
            else:
                cur = cand
        if cur:
            lines.append(cur)
    return lines


def build_printable_worksheet_pdf(
    problems: list[dict[str, Any]],
    title: str = "下一笔 · 本周错题纯净重做卷",
    subtitle: str = "",
    prereq_focus: str = "",
) -> bytes:
    """将精选错题渲染为可直接打印的纯净多页 A4 PDF（不含答案与旧草稿）."""
    f_title = _load_font(34, bold=True)
    f_sub = _load_font(20, bold=False)
    f_head = _load_font(23, bold=True)
    f_body = _load_font(21, bold=False)
    f_small = _load_font(17, bold=False)

    per_page = 2
    total = len(problems)
    chunks = [problems[i : i + per_page] for i in range(0, max(1, total), per_page)]
    pages: list[Image.Image] = []
    content_w = A4_W - MARGIN_X * 2

    for page_idx, chunk in enumerate(chunks):
        page = Image.new("RGB", (A4_W, A4_H), (255, 255, 255))
        draw = ImageDraw.Draw(page)
        y = MARGIN_TOP

        if page_idx == 0:
            draw.text((MARGIN_X, y), title[:48], fill=(20, 24, 28), font=f_title)
            y += 48
            if subtitle:
                draw.text((MARGIN_X, y), subtitle[:72], fill=(75, 85, 95), font=f_sub)
                y += 32
            if prereq_focus:
                draw.rectangle(
                    [MARGIN_X, y, A4_W - MARGIN_X, y + 40],
                    fill=(245, 247, 250),
                    outline=(180, 190, 200),
                    width=1,
                )
                draw.text((MARGIN_X + 14, y + 9), prereq_focus[:68], fill=(40, 50, 60), font=f_small)
                y += 52
            draw.text(
                (MARGIN_X, y),
                "日期：____________    开始时间：________    收笔时间：________    盖住旧稿独立写出第一步！",
                fill=(90, 100, 110),
                font=f_small,
            )
            y += 34
            draw.line([(MARGIN_X, y), (A4_W - MARGIN_X, y)], fill=(45, 55, 65), width=2)
            y += 22
        else:
            draw.text(
                (MARGIN_X, y),
                f"{title[:36]}（第 {page_idx + 1} / {len(chunks)} 页）",
                fill=(80, 90, 100),
                font=f_small,
            )
            y += 32
            draw.line([(MARGIN_X, y), (A4_W - MARGIN_X, y)], fill=(190, 196, 204), width=1)
            y += 20

        if not chunk:
            draw.text(
                (MARGIN_X, y + 80),
                "近两周暂无待重做错题，太棒了！保持现在的晚间节奏。",
                fill=(60, 70, 80),
                font=f_head,
            )
            pages.append(page)
            continue

        avail_h = A4_H - MARGIN_BOTTOM - y
        slot_h = avail_h // max(1, len(chunk))

        for slot_i, item in enumerate(chunk):
            slot_top = y + slot_i * slot_h
            slot_bottom = slot_top + slot_h - 18
            prob_no = page_idx * per_page + slot_i + 1
            subj = str(item.get("subject") or "数学")
            topic = str(item.get("knowledge_point") or "").strip()[:20]
            prereq = str(item.get("prereq_label") or "").strip()[:28]
            header_txt = f"第 {prob_no} 题  [{subj}]"
            if topic:
                header_txt += f"  {topic}"
            if prereq:
                header_txt += f"  （前置根基：{prereq}）"
            draw.text((MARGIN_X, slot_top), header_txt[:66], fill=(15, 23, 32), font=f_head)
            cur_y = slot_top + 36

            img_path = item.get("image_abs_path")
            embedded_img = False
            if img_path and Path(img_path).is_file():
                try:
                    with Image.open(img_path) as raw_im:
                        if raw_im.width * raw_im.height > 40_000_000:
                            raise ValueError("image_too_large")
                        im = ImageOps.exif_transpose(raw_im).convert("RGB")
                        max_img_w = content_w
                        max_img_h = min(410, max(200, int(slot_h * 0.50)))
                        ratio = min(max_img_w / max(1, im.width), max_img_h / max(1, im.height), 1.0)
                        nw = max(1, int(im.width * ratio))
                        nh = max(1, int(im.height * ratio))
                        if ratio < 1.0:
                            im = im.resize((nw, nh), Image.Resampling.LANCZOS)
                        page.paste(im, (MARGIN_X, cur_y))
                        draw.rectangle(
                            [MARGIN_X, cur_y, MARGIN_X + nw, cur_y + nh],
                            outline=(210, 215, 220),
                            width=1,
                        )
                        cur_y += nh + 14
                        embedded_img = True
                except Exception:
                    embedded_img = False

            if not embedded_img:
                raw_q = str(item.get("question_text") or "（原题待补录）").strip()
                q_text = format_latex_for_print(raw_q)[:420] or "（原题待补录）"
                wrapped = _wrap_text(draw, q_text, f_body, content_w - 16)
                for line in wrapped[:10]:
                    draw.text((MARGIN_X + 8, cur_y), line, fill=(25, 32, 40), font=f_body)
                    cur_y += 30
                cur_y += 10

            # 留白作答区（温和浅灰虚线底边框 + 独立复盘自检小栏）
            if slot_bottom - cur_y >= 60:
                draw.rectangle(
                    [MARGIN_X, cur_y, A4_W - MARGIN_X, slot_bottom - 26],
                    outline=(220, 224, 230),
                    width=1,
                )
                draw.text(
                    (MARGIN_X + 10, cur_y + 6),
                    "独立推演区（先写第一步关系式 / 受力图 / 辅助线）：",
                    fill=(155, 165, 175),
                    font=f_small,
                )
            draw.text(
                (MARGIN_X, slot_bottom - 20),
                "自评：[  ] 零提示独立写完    [  ] 写出第一步    [  ] 还需回看",
                fill=(110, 120, 130),
                font=f_small,
            )

        # 页脚
        draw.text(
            (A4_W - MARGIN_X - 180, A4_H - 42),
            f"第 {page_idx + 1} / {len(chunks)} 页 · 下一笔",
            fill=(140, 148, 156),
            font=f_small,
        )
        pages.append(page)

    buf = io.BytesIO()
    pages[0].save(
        buf,
        format="PDF",
        resolution=150.0,
        save_all=True,
        append_images=pages[1:],
    )
    return buf.getvalue()
