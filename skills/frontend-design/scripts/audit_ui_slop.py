#!/usr/bin/env python3
"""Deterministic static anti-slop auditor for web/UI source files (.html/.jsx/.tsx/.css)."""

from __future__ import annotations

import argparse
import os
import re
import sys
from dataclasses import dataclass
from pathlib import Path

UI_EXTENSIONS = {".html", ".htm", ".jsx", ".tsx", ".css"}
SKIP_DIRS = {".git", "node_modules", "dist", "build", "target", ".next", "__pycache__"}

PURPLE_RE = r"(?:#(?:6366f1|7c3aed|8b5cf6|9333ea|a855f7|6d28d9|5b21b6|4f46e5)|purple|indigo|violet)"
BLUE_RE = r"(?:#(?:3b82f6|2563eb|1d4ed8|0ea5e9|06b6d4|38bdf8|60a5fa)|blue|cyan|sky)"

RE_DIALOG_CALL = re.compile(
    r"(?<![.\w$])(?:(?:window|globalThis)\.)?(alert|confirm|prompt)\s*\("
)
RE_DIALOG_DEF_PREFIX = re.compile(
    r"(?:^|[;\n{])\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s+|(?:public|private|protected|static|readonly)\s+)*$"
)
RE_GRADIENT_START = re.compile(r"(?:linear|radial|conic)-gradient\s*\(", re.IGNORECASE)
RE_PURPLE_HEX_OR_NAME = re.compile(PURPLE_RE, re.IGNORECASE)
RE_BLUE_HEX_OR_NAME = re.compile(BLUE_RE, re.IGNORECASE)

RE_TW_FROM_PURPLE = re.compile(r"\bfrom-(?:indigo|purple|violet)-\d{2,3}\b", re.IGNORECASE)
RE_TW_TO_BLUE = re.compile(r"\bto-(?:blue|sky|cyan)-\d{2,3}\b", re.IGNORECASE)
RE_TW_FROM_BLUE = re.compile(r"\bfrom-(?:blue|sky|cyan)-\d{2,3}\b", re.IGNORECASE)
RE_TW_TO_PURPLE = re.compile(r"\bto-(?:indigo|purple|violet)-\d{2,3}\b", re.IGNORECASE)

RE_LEFT_BORDER_CSS = re.compile(r"border-left(?:-width)?\s*:\s*([3-9]|\d{2,})px\b", re.IGNORECASE)
RE_LEFT_BORDER_TW = re.compile(
    r"\bborder-l-(?:(?:[3-9]|1[0-9])\b|\[(?:[3-9]|\d{2,})px\](?![\w-]))"
)
RE_LEFT_BORDER_JS = re.compile(r"borderLeft\s*:\s*['\"]([3-9]|\d{2,})px\b", re.IGNORECASE)
RE_PLACEHOLDER_IMG = re.compile(
    r"https?://(?:[\w.-]+\.)?(?:unsplash\.com|images\.unsplash\.com|picsum\.photos|"
    r"via\.placeholder\.com|placeholder\.com|placehold\.co|lorempixel\.com)(?:/[^\s\"'`)]*)?",
    re.IGNORECASE,
)
RE_UPPERCASE_CSS = re.compile(r"text-transform\s*:\s*uppercase", re.IGNORECASE)
RE_MONO_CSS = re.compile(r"font-family\s*:[^;{}]*(?:monospace|JetBrains\s+Mono|Fira\s+Code|SFMono|Consolas)", re.IGNORECASE)
RE_TRACKING_CSS = re.compile(r"letter-spacing\s*:\s*(?:0?\.[1-9]|[1-9]\d*(?:\.\d+)?)\s*(?:em|rem|px)", re.IGNORECASE)
RE_TW_EYEBROW = re.compile(
    r"([\"'`])(?=[^\"'`]*\buppercase\b)(?=[^\"'`]*\bfont-mono\b)"
    r"(?=[^\"'`]*\b(?:tracking-(?:wide|wider|widest)\b|text-(?:xs\b|\[1[0-2]px\](?![\w-]))))[^\"'`]+\1",
    re.IGNORECASE,
)
RE_QUOTED_CLASS_OR_STR = re.compile(r"([\"'`])((?:\\.|(?!\1)[^\\])*)\1")
RE_DYNAMIC_COUNTER = re.compile(
    r"(?:setInterval|requestAnimationFrame|useState\s*\(\s*0\b|\b(?:fps|bpm|elapsed|countdown|timer|counter|telemetry|percent|progress)\b|"
    r"class(?:Name)?\s*=\s*[\"'][^\"']*\b(?:counter|timer|metric|fps|stat-value|kpi)\b)",
    re.IGNORECASE,
)
RE_TABULAR_NUMS = re.compile(r"(?:font-variant-numeric\s*:\s*[^;{}]*tabular-nums|\btabular-nums\b)", re.IGNORECASE)
RE_SCRIPT_BLOCK = re.compile(r"<script\b[^>]*>(.*?)</script>", re.IGNORECASE | re.DOTALL)
RE_STYLE_BLOCK = re.compile(r"<style\b[^>]*>(.*?)</style>", re.IGNORECASE | re.DOTALL)
RE_EVENT_HANDLER_ATTR = re.compile(r"\bon[a-z]+\s*=\s*([\"'])(.*?)\1", re.IGNORECASE | re.DOTALL)
RE_ARROW_CHAIN_TEXT = re.compile(r"\S\s*(?:->|=>)\s*\S")
RE_JS_STR_LITERAL = re.compile(r"([\"'])((?:\\.|(?!\1)[^\\\n])*)\1")


@dataclass
class Finding:
    path: str
    line: int
    severity: str
    rule: str
    message: str


def _blank_preserving_lines(text: str) -> str:
    return "".join("\n" if ch == "\n" else " " for ch in text)


def _strip_js_comments(text: str) -> str:
    """Strip /* ... */ and // ... comments while preserving string literals and newlines."""
    out: list[str] = []
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if ch in ("'", '"', "`"):
            quote = ch
            start = i
            i += 1
            while i < n:
                if text[i] == "\\":
                    i += 2
                    continue
                if text[i] == quote:
                    i += 1
                    break
                i += 1
            out.append(text[start:i])
        elif text.startswith("/*", i):
            end = text.find("*/", i + 2)
            end = n if end == -1 else end + 2
            out.append(_blank_preserving_lines(text[i:end]))
            i = end
        elif text.startswith("//", i):
            end = text.find("\n", i + 2)
            end = n if end == -1 else end
            out.append(" " * (end - i))
            i = end
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _strip_css_comments(text: str) -> str:
    return re.sub(r"/\*.*?\*/", lambda m: _blank_preserving_lines(m.group(0)), text, flags=re.DOTALL)


def strip_comments(text: str, ext: str) -> str:
    if ext in {".html", ".htm"}:
        out = re.sub(r"<!--.*?-->", lambda m: _blank_preserving_lines(m.group(0)), text, flags=re.DOTALL)
        out = RE_STYLE_BLOCK.sub(lambda m: m.group(0).replace(m.group(1), _strip_css_comments(m.group(1)), 1), out)
        out = RE_SCRIPT_BLOCK.sub(lambda m: m.group(0).replace(m.group(1), _strip_js_comments(m.group(1)), 1), out)
        return out
    if ext == ".css":
        return _strip_css_comments(text)
    return _strip_js_comments(text)


def line_at(text: str, index: int) -> int:
    return text.count("\n", 0, index) + 1


def _mask_js_strings(code: str) -> str:
    return RE_JS_STR_LITERAL.sub(lambda m: m.group(1) + _blank_preserving_lines(m.group(2)) + m.group(1), code)


def _find_blocking_dialogs(code: str, base_offset: int, full_text: str, rel: str, findings: list[Finding]) -> None:
    masked = _mask_js_strings(code)
    for m in RE_DIALOG_CALL.finditer(masked):
        prefix = masked[max(0, m.start() - 120):m.start()]
        # Skip function/method declarations like `function confirm(msg) {` or `confirm(msg: string) {`
        if re.search(r"\bfunction\s+$", prefix):
            continue
        if RE_DIALOG_DEF_PREFIX.search(prefix) and not re.match(r"^(?:window|globalThis)\.", m.group(0)):
            # Verify whether the matching ')' is immediately followed by an opening '{' or TS return type '{'
            depth = 1
            j = m.end()
            while j < len(masked) and depth > 0:
                if masked[j] == "(":
                    depth += 1
                elif masked[j] == ")":
                    depth -= 1
                j += 1
            after = masked[j:j + 80]
            if re.match(r"\s*(?::\s*[^=>{]+)?\{", after):
                continue
        findings.append(
            Finding(
                rel,
                line_at(full_text, base_offset + m.start()),
                "ERROR",
                "BLOCKING_DIALOG",
                "Avoid blocking alert/confirm/prompt dialogs; use non-blocking inline UI or accessible modal.",
            )
        )


def _iter_gradient_calls(text: str) -> list[tuple[int, str]]:
    results: list[tuple[int, str]] = []
    n = len(text)
    for m in RE_GRADIENT_START.finditer(text):
        depth = 1
        i = m.end()
        in_quote: str | None = None
        while i < n and depth > 0:
            ch = text[i]
            if in_quote:
                if ch == "\\":
                    i += 2
                    continue
                if ch == in_quote:
                    in_quote = None
            else:
                if ch in ("'", '"'):
                    in_quote = ch
                elif ch == "(":
                    depth += 1
                elif ch == ")":
                    depth -= 1
            i += 1
        results.append((m.start(), text[m.start():i]))
    return results


def _iter_visible_text_nodes(text: str, ext: str) -> list[tuple[int, str]]:
    """Return (offset, text_slice) for visible UI text nodes, ignoring <script>/<style>, tags, and JS expressions."""
    nodes: list[tuple[int, str]] = []
    if ext in {".html", ".htm"}:
        cleaned = RE_SCRIPT_BLOCK.sub(lambda m: _blank_preserving_lines(m.group(0)), text)
        cleaned = RE_STYLE_BLOCK.sub(lambda m: _blank_preserving_lines(m.group(0)), cleaned)
        i = 0
        n = len(cleaned)
        while i < n:
            if cleaned[i] == "<":
                in_q: str | None = None
                i += 1
                while i < n:
                    ch = cleaned[i]
                    if in_q:
                        if ch == in_q:
                            in_q = None
                    elif ch in ("'", '"'):
                        in_q = ch
                    elif ch == ">":
                        i += 1
                        break
                    i += 1
                start = i
                nxt = cleaned.find("<", i)
                end = n if nxt == -1 else nxt
                if end > start:
                    nodes.append((start, cleaned[start:end]))
                i = end
            else:
                i += 1
        return nodes

    # .jsx / .tsx: only scan text inside genuine JSX tags <Tag ...>...</Tag>, skipping {...} JS expressions
    i = 0
    n = len(text)
    tag_depth = 0
    while i < n:
        ch = text[i]
        if ch in ("'", '"', "`"):
            q = ch
            i += 1
            while i < n:
                if text[i] == "\\":
                    i += 2
                    continue
                if text[i] == q:
                    i += 1
                    break
                i += 1
        elif tag_depth > 0 and ch == "{":
            brace = 1
            i += 1
            while i < n and brace > 0:
                c = text[i]
                if c in ("'", '"', "`"):
                    q = c
                    i += 1
                    while i < n:
                        if text[i] == "\\":
                            i += 2
                            continue
                        if text[i] == q:
                            i += 1
                            break
                        i += 1
                    continue
                if c == "{":
                    brace += 1
                elif c == "}":
                    brace -= 1
                i += 1
        elif ch == "<" and i + 1 < n:
            rest = text[i + 1:]
            is_close = rest.startswith("/")
            is_frag = rest.startswith(">") or rest.startswith("/>")
            is_open = bool(re.match(r"^[A-Za-z_$][\w$.:-]*(?=[\s/>])", rest))
            is_close_name = bool(re.match(r"^/[A-Za-z_$][\w$.:-]*\s*>", rest))
            if is_frag or is_open or is_close_name:
                # Walk to tag closing '>' respecting quotes and '{...}'
                i += 1
                in_q: str | None = None
                expr_depth = 0
                self_closing = False
                while i < n:
                    c = text[i]
                    if in_q:
                        if c == "\\":
                            i += 2
                            continue
                        if c == in_q:
                            in_q = None
                    elif expr_depth > 0:
                        if c in ("'", '"', "`"):
                            q = c
                            i += 1
                            while i < n:
                                if text[i] == "\\":
                                    i += 2
                                    continue
                                if text[i] == q:
                                    i += 1
                                    break
                                i += 1
                            continue
                        if c == "{":
                            expr_depth += 1
                        elif c == "}":
                            expr_depth -= 1
                    else:
                        if c in ("'", '"'):
                            in_q = c
                        elif c == "{":
                            expr_depth += 1
                        elif c == ">":
                            self_closing = i > 0 and text[i - 1] == "/"
                            i += 1
                            break
                    i += 1
                if is_close or is_close_name:
                    tag_depth = max(0, tag_depth - 1)
                elif not self_closing:
                    tag_depth += 1
                continue
            i += 1
        elif tag_depth > 0:
            start = i
            while i < n and text[i] not in "<{":
                i += 1
            if i > start:
                nodes.append((start, text[start:i]))
        else:
            i += 1
    return nodes


def audit_file(path: Path) -> list[Finding]:
    ext = path.suffix.lower()
    if ext not in UI_EXTENSIONS:
        return []

    raw = path.read_text(encoding="utf-8", errors="replace")
    cleaned = strip_comments(raw, ext)
    findings: list[Finding] = []
    rel = str(path)

    # 1. BLOCKING_DIALOG (HTML <script>/on*= handlers, and JSX/TSX code)
    if ext in {".html", ".htm"}:
        for m in RE_SCRIPT_BLOCK.finditer(cleaned):
            _find_blocking_dialogs(m.group(1), m.start(1), cleaned, rel, findings)
        for m in RE_EVENT_HANDLER_ATTR.finditer(cleaned):
            _find_blocking_dialogs(m.group(2), m.start(2), cleaned, rel, findings)
    elif ext in {".jsx", ".tsx"}:
        # Mask JSX text nodes so natural prose inside <p>confirm (yes)</p> is excluded
        code_view = list(cleaned)
        for start, slice_text in _iter_visible_text_nodes(cleaned, ext):
            for idx, ch in enumerate(slice_text):
                if ch != "\n":
                    code_view[start + idx] = " "
        _find_blocking_dialogs("".join(code_view), 0, cleaned, rel, findings)

    # 2. AI_PURPLE_BLUE_GRADIENT
    for pos, block in _iter_gradient_calls(cleaned):
        if RE_PURPLE_HEX_OR_NAME.search(block) and RE_BLUE_HEX_OR_NAME.search(block):
            findings.append(Finding(rel, line_at(cleaned, pos), "ERROR", "AI_PURPLE_BLUE_GRADIENT",
                                    "Banned default AI purple-to-blue gradient detected."))
    for m in RE_QUOTED_CLASS_OR_STR.finditer(cleaned):
        cls_val = m.group(2)
        if (RE_TW_FROM_PURPLE.search(cls_val) and RE_TW_TO_BLUE.search(cls_val)) or (
            RE_TW_FROM_BLUE.search(cls_val) and RE_TW_TO_PURPLE.search(cls_val)
        ):
            findings.append(Finding(rel, line_at(cleaned, m.start()), "ERROR", "AI_PURPLE_BLUE_GRADIENT",
                                    "Banned Tailwind purple/indigo-to-blue gradient utility detected."))

    # 3. LEFT_BORDER_ACCENT_CARD
    for rx in (RE_LEFT_BORDER_CSS, RE_LEFT_BORDER_TW, RE_LEFT_BORDER_JS):
        for m in rx.finditer(cleaned):
            findings.append(Finding(rel, line_at(cleaned, m.start()), "ERROR", "LEFT_BORDER_ACCENT_CARD",
                                    "Banned thick left-border accent card; use surface tint or compact status badge."))

    # 4. ALL_CAPS_MONO_EYEBROW
    for m in RE_TW_EYEBROW.finditer(cleaned):
        findings.append(Finding(rel, line_at(cleaned, m.start()), "ERROR", "ALL_CAPS_MONO_EYEBROW",
                                "Banned ALL-CAPS monospace tracked eyebrow class combination."))
    for m in re.finditer(r"\{[^{}]*\}", cleaned, re.DOTALL):
        rule_body = m.group(0)
        if RE_UPPERCASE_CSS.search(rule_body) and RE_MONO_CSS.search(rule_body) and RE_TRACKING_CSS.search(rule_body):
            findings.append(Finding(rel, line_at(cleaned, m.start()), "ERROR", "ALL_CAPS_MONO_EYEBROW",
                                    "Banned CSS rule combining uppercase, monospace, and wide tracking."))

    # 5. PLACEHOLDER_IMAGE_SERVICE
    for m in RE_PLACEHOLDER_IMG.finditer(cleaned):
        findings.append(Finding(rel, line_at(cleaned, m.start()), "ERROR", "PLACEHOLDER_IMAGE_SERVICE",
                                f"External placeholder image URL not allowed: {m.group(0)}"))

    # 6. ASCII_ARROW_CHAIN (visible UI text nodes & UI string literals; never JS arrow functions)
    if ext in {".html", ".htm", ".jsx", ".tsx"}:
        for start, slice_text in _iter_visible_text_nodes(cleaned, ext):
            if RE_ARROW_CHAIN_TEXT.search(slice_text):
                findings.append(Finding(rel, line_at(cleaned, start), "WARN", "ASCII_ARROW_CHAIN",
                                        "ASCII arrow chain ('->' / '=>') in UI text; replace with layout spacing or SVG icon."))
        if ext in {".jsx", ".tsx"}:
            for m in RE_JS_STR_LITERAL.finditer(cleaned):
                if re.search(r"\w\s*(?:->|=>)\s*\w", m.group(2)):
                    findings.append(Finding(rel, line_at(cleaned, m.start()), "WARN", "ASCII_ARROW_CHAIN",
                                            "ASCII arrow chain in UI string literal; avoid arrow soup in labels."))

    # 7. MISSING_TABULAR_NUMS on files with dynamic counters
    if RE_DYNAMIC_COUNTER.search(cleaned) and not RE_TABULAR_NUMS.search(cleaned):
        findings.append(Finding(rel, 1, "WARN", "MISSING_TABULAR_NUMS",
                                "Dynamic counter/telemetry detected without 'tabular-nums'; digits may jitter horizontally."))

    return findings


def collect_targets(paths: list[str]) -> tuple[list[Path], int]:
    targets: list[Path] = []
    missing = 0
    for raw in paths:
        p = Path(raw)
        if not p.exists():
            print(f"[audit_ui_slop] path not found: {raw}", file=sys.stderr)
            missing += 1
            continue
        if p.is_file():
            if p.suffix.lower() in UI_EXTENSIONS:
                targets.append(p)
        elif p.is_dir():
            for root, dirs, files in os.walk(p):
                dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
                for name in sorted(files):
                    fp = Path(root) / name
                    if fp.suffix.lower() in UI_EXTENSIONS:
                        targets.append(fp)
    return targets, missing


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Deterministic anti-slop auditor for UI files.")
    parser.add_argument("paths", nargs="+", help="UI files or directories to scan (.html/.jsx/.tsx/.css).")
    parser.add_argument("--strict", action="store_true", help="Treat WARN findings as exit code 1 as well.")
    args = parser.parse_args(argv)

    targets, missing = collect_targets(args.paths)
    all_findings: list[Finding] = []
    for target in targets:
        all_findings.extend(audit_file(target))

    for f in all_findings:
        print(f"{f.path}:{f.line}: [{f.severity}] {f.rule}: {f.message}")

    errors = sum(1 for f in all_findings if f.severity == "ERROR")
    warns = sum(1 for f in all_findings if f.severity == "WARN")
    print(f"Scanned {len(targets)} UI file(s): {errors} error(s), {warns} warning(s).")
    if missing > 0 or errors > 0 or (args.strict and warns > 0):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
