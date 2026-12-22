#!/usr/bin/env python3
"""Join the Go route list, the router probes and the frontend calls into markdown tables.

Usage:
  python3 build_matrix.py go_routes.tsv routes_probe.out frontend_calls_resolved.tsv frontend_probe.out

  go_routes.tsv            output of go_routes.py
  routes_probe.out         `go run ./cmd/walk probe` over one concrete request per Go route
  frontend_calls_resolved.tsv  hand-resolved call sites (this directory)
  frontend_probe.out       `go run ./cmd/walk probe` over one request per row of the TSV,
                           same order as the TSV (comment lines skipped)

Prints four markdown sections to stdout: the Go route table, the frontend call table, the broken
calls and a summary block with the counts quoted in endpoint-matrix.md.
"""
import re
import sys
from collections import defaultdict

go_tsv, rprobe, fe_tsv, feprobe = sys.argv[1:5]
SAMPLE = {"electionID": "1", "tpsID": "2", "candidateID": "3", "voterID": "4", "userID": "5",
          "mediaID": "6", "slot": "primary", "checkinId": "7", "checkinID": "7", "channel": "x"}

# Flags keyed by Go handler expression -------------------------------------------------
# S: reads/writes a table in the secrecy sub-plan scope (R = read, W = write, D = delete)
SECRECY = {
    "votingHandler.CastOnlineVote": "W votes, vote_tokens, vote_stats, voter_status.vote_token_hash",
    "votingHandler.CastTPSVote": "W votes, vote_tokens, vote_stats, voter_status.vote_token_hash",
    "votingHandler.CastBallotFromQR": "W tps_ballot_scans, votes, voter_status.vote_token_hash",
    "votingHandler.ScanTPSCandidate": "W tps_ballot_scans, votes, voter_status.vote_token_hash",
    "votingHandler.ParseBallotQR": "R voter_status.vote_token_hash (SELECT ... FOR UPDATE row)",
    "votingHandler.SubmitDigitalSignature": "R+W voter_status.vote_token_hash (full-row UpdateStatus)",
    "votingHandler.GetVoterTPSQR": "R voter_status.vote_token_hash (GetStatusForUpdate/EnsureStatus)",
    "votingHandler.GenerateVoterTPSQR": "R voter_status.vote_token_hash (GetStatusForUpdate/EnsureStatus)",
    "electionVoterHandler.AdminBlacklist": "R voter_status.vote_token_hash, D votes by token_hash, W hash=NULL",
    "electionAdminHandler.GetSummary": "R votes (counts by channel)",
    "candidateHandler.ListPublic": "R votes (per-candidate totals via StatsProvider)",
    "candidateHandler.DetailPublic": "R votes (per-candidate totals via StatsProvider)",
    "candidateAdminHandler.List": "R votes (per-candidate totals)",
    "candidateAdminHandler.Create": "R votes (per-candidate totals in response)",
    "candidateAdminHandler.Detail": "R votes (per-candidate totals)",
    "candidateAdminHandler.Update": "R votes (per-candidate totals in response)",
    "h.GetSummary": "R votes (live count snapshot)",
    "h.GetLiveCount": "R votes (per candidate, per TPS)",
    "h.GetDashboardCharts": "R votes; joins votes-voter via vote_tokens/voter_status.vote_token_hash (sql 05, 07)",
    "h.GetHourlyVotesByChannel": "R votes",
    "h.GetHourlyVotesByCandidate": "R votes",
    "h.GetTurnoutTimeline": "R votes",
    "h.GetFacultyCandidateHeatmap": "R votes JOIN vote_tokens/voter_status.vote_token_hash (sql 05)",
    "h.GetCohortCandidateVotes": "R votes JOIN vote_tokens/voter_status.vote_token_hash (sql 07)",
    "h.GetPeakHours": "R votes",
    "h.GetVotingVelocity": "R votes (gaps between consecutive cast_at)",
    "tpsAdminHandler.Monitor": "R votes (incl. votes.created_at, admin_repository_pgx.go:582)",
    "tpsHandler.AdminListTPSElection": "R votes (per-TPS totals via GetStats)",
    "tpsHandler.AdminGetTPSElection": "R votes (per-TPS totals via GetStats)",
    "tpsPanelHandler.Dashboard": "R votes (per-TPS totals, last cast_at)",
    "tpsPanelHandler.Stats": "R votes (same as Dashboard)",
    "tpsPanelHandler.Timeline": "R votes (hourly per TPS)",
}
# 4MB: request or response body can exceed 4 MB (Vercel limit 4.5 MB)
SIZE = {
    "dptHandler.Import": "REQ multipart CSV up to 10 MB (dpt/http_handler.go:41)",
    "electionVoterHandler.ExportToExcel": "RESP XLSX up to 10,000 voters with embedded signature images (electionvoter/export.go:42-45,136-150)",
    "votingHandler.SubmitDigitalSignature": "REQ base64 PNG in JSON, no size cap in Go (voting/service.go:1022-1060)",
    "dptHandler.ListAll": "RESP `limit` query has no upper cap (dpt/http_handler.go:145)",
}
NEAR = {  # under 4 MB but within ~1 MB of the limit
    "candidateAdminHandler.UploadMedia": "REQ file <= 3 MB (+512 KB form) (candidate/admin_http_handler.go:671)",
    "candidateAdminHandler.UploadProfileMedia": "REQ file <= 3 MB (+512 KB form)",
    "candidateAdminHandler.GetMedia": "RESP bytea <= 3 MB",
}
STUB = {
    "votingHandler.GetVotingReceipt": "stub: always has_voted=false (voting/service.go:389-396)",
    "votingHandler.GetTPSVotingStatus": "stub: always eligible=false, TPS_REQUIRED (voting/service.go:378-386)",
}


def concrete(pat):
    return re.sub(r"\{(\w+)\}", lambda m: SAMPLE.get(m.group(1), "1"), pat)


def norm(p):
    return p.rstrip("/") if p not in ("/", "/api/v1/") else p


def rel(p):
    if p.startswith("/api/v1"):
        return p[len("/api/v1"):] or "/"
    return p


go = [l.rstrip("\n").split("\t") for l in open(go_tsv) if l.strip() and not l.startswith("#")]
probe = {}
for l in open(rprobe):
    if not re.match(r"^(GET|POST|PUT|PATCH|DELETE) ", l):
        continue
    req, status, c404, c405, pat = l.rstrip("\n").split("\t")
    probe[req] = (int(status), c404 == "chi404=true", pat)

fe_rows = [l.rstrip("\n").split("\t") for l in open(fe_tsv) if l.strip() and not l.startswith("#")]
fe_probe = [l.rstrip("\n").split("\t") for l in open(feprobe) if re.match(r"^(GET|POST|PUT|PATCH|DELETE) ", l)]
assert len(fe_rows) == len(fe_probe), (len(fe_rows), len(fe_probe))

callers = defaultdict(list)  # (method, normalized go pattern) -> [(site, reach)]
broken = []
for row, pr in zip(fe_rows, fe_probe):
    site, method, path, reach = row[:4]
    note = row[4] if len(row) > 4 else ""
    status, c404, pat = int(pr[1]), pr[2] == "chi404=true", pr[4]
    if c404:
        broken.append((site, method, path, reach, note, pat))
    else:
        callers[(method, norm(pat))].append((site, reach))

# Which registration wins when a METHOD+pattern is registered twice: the probe shows only
# one handler answers; the copy inside the /admin/elections sub-router (main.go:307-311)
# is shadowed by the mount at main.go:417.
seen = defaultdict(list)
for r in go:
    seen[(r[1], norm(r[2]))].append(r)
n_distinct = len(seen)

rows = []
for r in go:
    src, method, pat, handler, auth = r
    m = "GET" if method == "ANY" else method
    key = (m, norm(pat))
    req = f"{m} {concrete(pat)}"
    st, c404, ppat = probe.get(req, (None, False, ""))
    dup = len(seen.get((method, norm(pat)), [])) > 1
    shadowed = c404 or (dup and src.startswith("pemira-api/cmd/api/main.go:") and int(src.rsplit(":", 1)[1]) < 417)
    rows.append(dict(src=src, method=method, pat=pat, handler=handler, auth=auth, key=key,
                     shadowed=shadowed, dup=dup, status=st))

used_handlers = set()
for x in rows:
    live = [c for c in callers.get(x["key"], []) if c[1] in ("live", "fallback")]
    x["live"] = live and not x["shadowed"]
    if x["live"]:
        used_handlers.add(x["handler"])
for x in rows:
    cs = callers.get(x["key"], []) if not x["shadowed"] else []
    if x["live"]:
        x["label"] = "used"
    elif x["handler"] in used_handlers:
        x["label"] = "alias"
    else:
        x["label"] = "unused"
    x["callers"] = cs

print("### Go route table\n")
print("| # | Method | Path (under /api/v1 unless absolute) | Registered at | Handler | Auth | Label | Frontend callers (file:line, reach) | Flags |")
print("|---|---|---|---|---|---|---|---|---|")
for i, x in enumerate(rows, 1):
    flags = []
    if x["shadowed"]:
        flags.append("**UNREACHABLE in Go** (shadowed by mount at main.go:417)" if not x["dup"] else "**UNREACHABLE duplicate** (the main.go:430-434 copy answers)")
    if x["handler"] in SECRECY:
        flags.append("**SECRECY**: " + SECRECY[x["handler"]])
    if x["handler"] in SIZE:
        flags.append("**>4MB**: " + SIZE[x["handler"]])
    if x["handler"] in NEAR:
        flags.append("near-4MB: " + NEAR[x["handler"]])
    if x["handler"] in STUB:
        flags.append("**STUB**: " + STUB[x["handler"]])
    cs = "<br>".join(f"`{s.replace('src/', 'pemira/src/')}` ({r})" for s, r in x["callers"]) or "-"
    print(f"| {i} | {x['method']} | `{rel(x['pat'])}` | `{x['src'].replace('pemira-api/', '')}` | `{x['handler']}` | {x['auth']} | {x['label']} | {cs} | {'; '.join(flags) or '-'} |")

print("\n### Frontend call table (every request variant -> Go route)\n")
print("| Call site | Method | Path sent | Reach | Go route (probe match) | Registered at | Note |")
print("|---|---|---|---|---|---|---|")
src_by_key = {}
for x in rows:
    if not x["shadowed"]:
        src_by_key.setdefault(x["key"], x["src"].replace("pemira-api/", ""))
for row, pr in zip(fe_rows, fe_probe):
    site, method, path, reach = row[:4]
    note = row[4] if len(row) > 4 else ""
    pat = pr[4]
    if pr[2] == "chi404=true":
        target, at = "**BROKEN: no route** (chi 404)", "-"
    else:
        target, at = f"`{rel(norm(pat))}`", f"`{src_by_key.get((method, norm(pat)), '?')}`"
    print(f"| `{site.replace('src/', 'pemira/src/')}` | {method} | `{path}` | {reach} | {target} | {at} | {note or '-'} |")

print("\n### Frontend calls with no Go route (broken calls)\n")
print("| Call site | Method | Path | Reach | Note | chi matched |")
print("|---|---|---|---|---|---|")
for site, method, path, reach, note, pat in broken:
    print(f"| `{site.replace('src/', 'pemira/src/')}` | {method} | `{path}` | {reach} | {note or '-'} | `{pat}` (404) |")

lab = defaultdict(int)
for x in rows:
    lab[x["label"]] += 1
reach_ct = defaultdict(int)
for r in fe_rows:
    reach_ct[r[3]] += 1
print("\n### Summary\n")
print(f"- registrations: {len(rows)} (distinct METHOD+path: {n_distinct})")
print(f"- under /api/v1: {sum(1 for x in rows if x['pat'].startswith('/api/v1'))}")
print(f"- from package RegisterRoutes/Mount: {sum(1 for x in rows if 'cmd/api/main.go' not in x['src'])}; direct in main.go: {sum(1 for x in rows if 'cmd/api/main.go' in x['src'])}")
print(f"- unreachable in Go: {sum(1 for x in rows if x['shadowed'])}")
print(f"- labels: " + ", ".join(f"{k} {v}" for k, v in sorted(lab.items())))
print(f"- secrecy-flagged registrations: {sum(1 for x in rows if x['handler'] in SECRECY)} (used: {sum(1 for x in rows if x['handler'] in SECRECY and x['label'] == 'used')}); >4MB: {sum(1 for x in rows if x['handler'] in SIZE)}")
print(f"- frontend request variants: {len(fe_rows)} (" + ", ".join(f"{k} {v}" for k, v in sorted(reach_ct.items())) + f"); broken: {len(broken)}")
print(f"- distinct Go routes reached by live/fallback frontend requests: {sum(1 for x in rows if x['label'] == 'used')}")
