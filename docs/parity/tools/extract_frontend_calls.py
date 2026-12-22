#!/usr/bin/env python3
"""List every API call site in pemira/src.

Usage: python3 extract_frontend_calls.py /path/to/pemira/src > calls.tsv

A call site is one textual call of `apiRequest(` / `apiRequest<...>(` (utils/apiClient.ts)
or of the global `fetch(` outside utils/apiClient.ts. For each one the script prints:
file:line, kind (apiRequest|fetch), the HTTP method found in the call's options
(default GET), the first argument (the path expression) with whitespace collapsed,
the enclosing top-level export, and how many times that export is referenced elsewhere
in src: importing files + same-file calls (0 = dead code; '-' = page component or
non-exported helper, resolved by hand).
Path expressions that are variables (url, path, ...) are resolved by hand in the matrix.
"""
import re
import sys
from pathlib import Path

root = Path(sys.argv[1])
CALL = re.compile(r"\b(apiRequest|fetch)\s*(<)?")


def balanced(text, i, open_ch, close_ch):
    depth, j, in_str = 0, i, None
    while j < len(text):
        c = text[j]
        if in_str:
            if c == "\\":
                j += 2
                continue
            if c == in_str:
                in_str = None
            elif in_str == "`" and text.startswith("${", j):
                k = balanced(text, j + 1, "{", "}")
                j = k + 1
                continue
        elif c in "'\"`":
            in_str = c
        elif c == open_ch:
            depth += 1
        elif c == close_ch:
            depth -= 1
            if depth == 0:
                return j
        j += 1
    return j


def first_arg(args):
    depth, in_str, j = 0, None, 0
    while j < len(args):
        c = args[j]
        if in_str:
            if c == "\\":
                j += 2
                continue
            if c == in_str:
                in_str = None
            elif in_str == "`" and args.startswith("${", j):
                j = balanced(args, j + 1, "{", "}") + 1
                continue
        elif c in "'\"`":
            in_str = c
        elif c in "([{<":
            depth += 1
        elif c in ")]}>":
            depth -= 1
        elif c == "," and depth == 0:
            return args[:j]
        j += 1
    return args


ALL = {f: f.read_text() for f in root.rglob("*.ts*") if "__tests__" not in f.as_posix()}
TOP = re.compile(r"^export\s+(?:const|async\s+function|function)\s+(\w+)", re.M)


def enclosing_export(text, pos):
    names = [m for m in TOP.finditer(text) if m.start() < pos]
    return names[-1].group(1) if names else "-"


def ref_count(name, deffile):
    """Reachability heuristic for an exported name: number of other files that import it
    from the defining module, plus same-file calls `name(` other than the declaration."""
    if name == "-":
        return "-"
    mod = deffile.stem
    imp = re.compile(r"import\s*\{[^}]*\b%s\b[^}]*\}\s*from\s*['\"][^'\"]*/%s['\"]" % (re.escape(name), re.escape(mod)), re.S)
    n = sum(1 for f, t in ALL.items() if f != deffile and imp.search(t))
    own = ALL[deffile]
    n += len(re.findall(r"(?<![\w.])%s\s*\(" % re.escape(name), own)) - len(re.findall(r"function\s+%s\s*\(" % re.escape(name), own))
    return str(max(n, 0))


rows = []
for f in sorted(root.rglob("*.ts*")):
    rel = f.relative_to(root.parent).as_posix()
    if "__tests__" in rel:
        continue
    text = f.read_text()
    for m in CALL.finditer(text):
        kind = m.group(1)
        if kind == "fetch" and rel.endswith("utils/apiClient.ts"):
            # the one fetch inside apiRequest itself is the client, not a call site
            continue
        if kind == "apiRequest" and rel.endswith("utils/apiClient.ts"):
            continue
        pre = text[max(0, m.start() - 20):m.start()]
        if re.search(r"(import|export const|function)\s*\{?[^\n]*$", pre) and kind == "apiRequest" and "await" not in pre and "return" not in pre and "(" not in pre[-2:]:
            # skip `import { apiRequest }` and the declaration
            if not text[m.end():].lstrip().startswith(("(", "<")):
                continue
        j = m.end()
        if m.group(2):
            j = balanced(text, j - 1, "<", ">") + 1
        while j < len(text) and text[j].isspace():
            j += 1
        if j >= len(text) or text[j] != "(":
            continue
        k = balanced(text, j, "(", ")")
        args = text[j + 1:k]
        path = " ".join(first_arg(args).split())
        mm = re.search(r"method:\s*['\"](\w+)['\"]", args)
        method = mm.group(1) if mm else ("GET?" if "method" in args else "GET")
        line = text.count("\n", 0, m.start()) + 1
        fn = enclosing_export(text, m.start())
        rows.append((f"{rel}:{line}", kind, method, path, fn, ref_count(fn, f)))

for r in rows:
    print("\t".join(r))
print(f"# total call sites: {len(rows)}", file=sys.stderr)
