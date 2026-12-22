#!/usr/bin/env python3
"""Generate a route-walker Go program from pemira-api/cmd/api/main.go.

Usage (run from a scratch COPY of pemira-api made without .env* and backup/):
    rsync -a --exclude='.env*' --exclude='backup/' --exclude='.git/' pemira-api/ $SCRATCH/api/
    python3 gen_route_walker.py $SCRATCH/api
    cd $SCRATCH/api && go run ./cmd/walk walk            # every registered route (chi.Walk)
    cd $SCRATCH/api && go run ./cmd/walk probe < req.txt # resolve concrete requests

The generated program builds the router exactly as main.go does (same source
lines, nil database pool, fixed test JWT secret) and then either:
  walk  - prints "METHOD PATTERN" for every endpoint reachable through chi.Walk;
  probe - reads "METHOD /path" lines on stdin, sends each through the router with an
          admin JWT and prints status, the matched chi RoutePattern, and whether the
          404 came from chi (no handler) rather than from a handler.
It never reaches a database: the pool points at 127.0.0.1:1, so a handler that queries
answers with its own error (JSON body, usually 500), which proves the request reached a
handler; chi's own 404/405 has a plain-text body and is reported as chi404/chi405.
"""
import re
import sys
from pathlib import Path

root = Path(sys.argv[1])
src = (root / "cmd/api/main.go").read_text()

# 1. config: fixed secret, no env
src = re.sub(
    r"cfg, err := config\.Load\(\)\n\tif err != nil \{.*?\n\t\}\n",
    'cfg := &config.Config{JWTSecret: "walk-secret"}\n\tvar err error\n\t_ = err\n',
    src, count=1, flags=re.S)
# 2. pool: nil
src = re.sub(
    r"pool, err := database\.NewPostgresPool\(ctx, cfg\.DatabaseURL\)\n\tif err != nil \{.*?\n\t\}\n\tdefer pool\.Close\(\)\n",
    'pool, _ := pgxpool.New(ctx, "postgres://walk:walk@127.0.0.1:1/walk?connect_timeout=1")\n\tdefer pool.Close()\n',
    src, count=1, flags=re.S)
src = src.replace('"pemira-api/pkg/database"', '"github.com/jackc/pgx/v5/pgxpool"\n\t"pemira-api/internal/shared/constants"\n\t"net/http/httptest"\n\t"bufio"\n\t"fmt"')
src = src.replace('\t"os/signal"\n', "").replace('\t"syscall"\n', "")
# 3. probe middleware right after router creation
src = src.replace("r := chi.NewRouter()\n", "r := chi.NewRouter()\n\tr.Use(probeMW)\n", 1)
# 4. replace server start with walk/probe
i = src.index("\tsrv := &http.Server{")
j = src.index("\nfunc parseOrigins")
src = src[:i] + '\trunTool(r, jwtManager)\n}\n' + src[j:]

src += r'''
type patKey struct{}

func probeMW(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		next.ServeHTTP(w, req)
		if p, ok := req.Context().Value(patKey{}).(*string); ok {
			*p = chi.RouteContext(req.Context()).RoutePattern()
		}
	})
}

func runTool(r chi.Router, jm *auth.JWTManager) {
	if len(os.Args) > 1 && os.Args[1] == "probe" {
		vid := int64(1)
		tok, _ := jm.GenerateAccessToken(&auth.UserAccount{ID: 1, Role: constants.RoleSuperAdmin, VoterID: &vid})
		sc := bufio.NewScanner(os.Stdin)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if line == "" || strings.HasPrefix(line, "#") {
				continue
			}
			parts := strings.SplitN(line, " ", 2)
			req := httptest.NewRequest(parts[0], parts[1], strings.NewReader("{}"))
			req.Header.Set("Authorization", "Bearer "+tok)
			req.Header.Set("Content-Type", "application/json")
			var pat string
			req = req.WithContext(context.WithValue(req.Context(), patKey{}, &pat))
			rec := httptest.NewRecorder()
			func() {
				defer func() { recover() }()
				r.ServeHTTP(rec, req)
			}()
			body := rec.Body.String()
			chi404 := rec.Code == 404 && strings.HasPrefix(body, "404 page not found")
			chi405 := rec.Code == 405 && !strings.HasPrefix(body, "{")
			fmt.Printf("%s\t%d\tchi404=%v\tchi405=%v\t%s\n", line, rec.Code, chi404, chi405, pat)
		}
		return
	}
	_ = chi.Walk(r, func(method, route string, h http.Handler, mws ...func(http.Handler) http.Handler) error {
		fmt.Printf("%s %s\n", method, route)
		return nil
	})
}
'''
(root / "cmd/walk").mkdir(parents=True, exist_ok=True)
(root / "cmd/walk/main.go").write_text(src)
print("wrote", root / "cmd/walk/main.go")
