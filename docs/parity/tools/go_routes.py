#!/usr/bin/env python3
"""Statically list every route registered by pemira-api/cmd/api/main.go.

Usage: python3 go_routes.py /path/to/pemira-api > go_routes.tsv

Walks main.go line by line, tracking chi r.Route(...) prefixes, r.Group(...) blocks and
r.Use(httpMiddleware.X(...)) by brace depth, and inlines the package-level
RegisterRoutes/Mount functions that main.go actually calls. Output columns:
source file:line, METHOD, full pattern, handler expression, auth middleware chain.
`r.Handle` (all methods) is emitted once with method ANY.
The result is cross-checked against chi.Walk (gen_route_walker.py): same multiset of
METHOD+pattern, after chi.Walk's trailing "/" on sub-router roots is accounted for.
"""
import re
import sys
from pathlib import Path

api = Path(sys.argv[1])
REG = re.compile(r'\br(?:\.With\(([^)]*\)?)\))?\.(Get|Post|Put|Patch|Delete|Handle)\("([^"]*)",\s*([^)]*?\)?)\)\s*$')
INLINE = re.compile(r'\br()\.(Get|Post|Put|Patch|Delete)\("([^"]*)",\s*(func)\(w http')
ROUTE = re.compile(r'\br\.Route\("([^"]*)",\s*func')
GROUP = re.compile(r'\br\.Group\(func')
USE = re.compile(r"\br\.Use\(httpMiddleware\.(\w+)")
CALL = re.compile(r'^\s*(\w+)\.(RegisterRoutes|Mount)\(r\)')
PKG = {  # receiver variable in main.go -> (file, func) actually invoked
    "wsHandler": ("internal/ws/handler.go", "RegisterRoutes"),
    "voterProfileHandler": ("internal/voter/profile_handler.go", "RegisterRoutes"),
    "monitoringHandler": ("internal/monitoring/http_handler.go", "RegisterRoutes"),
    "analyticsHandler": ("internal/analytics/handler.go", "Mount"),
}
out = []


def join(prefix, p):
    if p == "/" and prefix:
        return prefix + "/"
    return (prefix.rstrip("/") + p) if prefix else p


def func_body(path, fname):
    lines = (api / path).read_text().splitlines()
    for i, l in enumerate(lines):
        if re.match(r"func \(\w+ \*\w+\) %s\(r chi\.Router\)" % fname, l):
            body = []
            for j in range(i + 1, len(lines)):
                if lines[j].startswith("}"):
                    return body
                body.append((j + 1, lines[j]))
    raise SystemExit(f"{fname} not found in {path}")


def walk(lines, fname, stack):
    """stack: list of frames {prefix, auth, depth}; lines: (lineno, text)."""
    depth = stack[-1]["depth"] if stack else 0
    for no, text in lines:
        code = text.split("//")[0]
        prefix = stack[-1]["prefix"] if stack else ""
        auth = [a for f in stack for a in f["auth"]]
        m = REG.search(code) or INLINE.search(code)
        if m:
            with_mw, meth, pat, handler = m.groups()
            chain = auth + ([re.sub(r"httpMiddleware\.|\(jwtManager\)", "", with_mw)] if with_mw else [])
            out.append((f"{fname}:{no}", "ANY" if meth == "Handle" else meth.upper(), join(prefix, pat), handler.strip(), ">".join(chain) or "public"))
        c = CALL.match(code)
        if c and c.group(1) in PKG:
            f, fn = PKG[c.group(1)]
            walk(func_body(f, fn), f"pemira-api/{f}", stack)
        u = USE.search(code)
        if u and stack:
            stack[-1]["auth"].append(u.group(1))
        opens, closes = code.count("{"), code.count("}")
        if ROUTE.search(code):
            depth += opens - closes
            stack.append({"prefix": join(prefix, ROUTE.search(code).group(1)).rstrip("/"), "auth": [], "depth": depth})
            continue
        if GROUP.search(code):
            depth += opens - closes
            stack.append({"prefix": prefix, "auth": [], "depth": depth})
            continue
        depth += opens - closes
        while stack and depth < stack[-1]["depth"]:
            stack.pop()


main = (api / "cmd/api/main.go").read_text().splitlines()
start = next(i for i, l in enumerate(main) if "r := chi.NewRouter()" in l)
end = next(i for i, l in enumerate(main) if "srv := &http.Server{" in l)
walk([(i + 1, main[i]) for i in range(start, end)], "pemira-api/cmd/api/main.go", [{"prefix": "", "auth": [], "depth": 0}])
for row in out:
    print("\t".join(row))
print(f"# routes: {len(out)}", file=sys.stderr)
