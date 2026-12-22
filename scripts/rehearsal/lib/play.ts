import { signature as drawSignature } from "./image";
import { Browser, expectReply, NoAnswerError, Pacer, sleep, type Options, type Reply, type Wire } from "./http";
import { keyOf, operatorOf, passwordOf, type Plan, type StationKey, type Voter } from "./plan";
import type { Journal } from "./state";
import { seeded } from "../../../tests/secrecy/lib/score";

export const ADMIN = "preview-admin";
/** Sign-ins wait this long for the app's own limits: the identifier-and-address window is 15 minutes. */
const SIGN_IN_PATIENCE = 20 * 60_000;

export type VisitStatus = {
  voter: { eligible: boolean; has_voted: boolean; voted_at: string | null };
  checkin: { id: number; status: string; tps: { id: number } } | null;
};
type Item = { id: number; status: string; voter: { nim: string } };

/** The people of the rehearsal, each with a browser of their own. Cookies are journalled, so a resumed run needs no new password check. */
export class Play {
  readonly electionId: number;
  private readonly browsers = new Map<string, Browser>();
  private readonly all: Pacer;
  private readonly signIns: Pacer;
  private readonly activations: Pacer;

  constructor(readonly plan: Plan, readonly journal: Journal, readonly wire: Wire, private readonly adminPassword: string | null, perMinute: number, private readonly stage: string) {
    this.electionId = journal.get<number>("election") ?? 0;
    this.all = new Pacer(perMinute);
    // The address limit of the app counts sign-ins and activations separately, and is lower than the cap on hashes.
    this.signIns = new Pacer(Math.max(1, Math.floor(perMinute * 0.65)));
    this.activations = new Pacer(Math.max(1, Math.floor(perMinute * 0.65)));
  }

  private passwordFor(username: string): string {
    if (username !== ADMIN) return passwordOf(this.plan, username);
    if (!this.adminPassword) throw new Error("the administrator has to sign in: --admin-password-file is needed");
    return this.adminPassword;
  }

  async signIn(browser: Browser, username: string, password = this.passwordFor(username), patienceMs = SIGN_IN_PATIENCE): Promise<Reply> {
    await Promise.all([this.all.turn(), this.signIns.turn()]);
    return browser.request("POST", "/api/v1/auth/login", { json: { username, password }, hash: true, repeatable: true, patienceMs });
  }

  /** The browser of a person; signs in when it has no session, or when the saved one has ended. */
  browser(username: string): Browser {
    const known = this.browsers.get(username);
    if (known) return known;
    const key = `cookies:${username}`;
    const b: Browser = new Browser(this.wire, this.stage, this.journal.get(key), (jar) => this.journal.put(key, jar), async () => (await this.signIn(b, username)).status === 200);
    this.browsers.set(username, b);
    return b;
  }
  /** A browser with nothing in it. */
  stranger = () => new Browser(this.wire, this.stage);
  get admin(): Browser {
    return this.browser(ADMIN);
  }
  voter = (v: Voter) => this.browser(v.nim);

  async ensureSignedIn(username: string): Promise<void> {
    const b = this.browser(username);
    if (!b.signedIn) expectReply(`sign-in of ${username}`, await this.signIn(b, username), 200);
  }

  /** Sets the password with the code from the committee. A code used by a request whose answer was lost shows at the sign-in. */
  async activate(v: Voter, code: string): Promise<void> {
    if (this.journal.has(`active:${v.nim}`)) return;
    await Promise.all([this.all.turn(), this.activations.turn()]);
    const reply = await this.stranger().request("POST", "/api/v1/auth/set-password", {
      json: { identifier: v.nim, code, new_password: passwordOf(this.plan, v.nim) }, hash: true, repeatable: true, patienceMs: SIGN_IN_PATIENCE,
    });
    if (reply.code === "INVALID_CODE") await this.ensureSignedIn(v.nim);
    else expectReply(`activation of ${v.nim}`, reply, 200);
    this.journal.put(`active:${v.nim}`, true);
  }

  candidateId = (number: number) => this.journal.need<number>(`candidate:${number}`);
  tpsId = (key: StationKey) => this.journal.need<number>(`station:${key}`);
  poster = (key: StationKey) => this.journal.need<string>(`poster:${key}`);
  /** Path prefix of a station's panel. */
  panel = (key: StationKey) => `/admin/elections/${this.electionId}/tps/${this.tpsId(key)}`;

  // ---------------------------------------------------------------- online

  /** The ballot as the page sends it. The key is always the same for this voter, so sending it twice is harmless. */
  castOnline(v: Voter, o: { key?: string; candidate?: number } & Options = {}): Promise<Reply> {
    const { key, candidate, ...rest } = o;
    const json = { election_id: this.electionId, candidate_id: candidate ?? this.candidateId(v.candidate ?? 1) };
    return this.voter(v).post("/voting/online/cast", json, { repeatable: true, patienceMs: 120_000, ...rest, headers: { "idempotency-key": key ?? keyOf(this.plan, `cast ${v.nim}`), ...rest.headers } });
  }

  sign(v: Voter): Promise<Reply> {
    const data = `data:image/png;base64,${drawSignature(seeded(this.plan.seed * 1000 + v.n)).toString("base64")}`;
    return this.voter(v).post("/voting/online/signature", { election_id: this.electionId, signature: data }, { timeoutMs: 60_000 });
  }

  /** The app's requests of /dashboard and /voting (src/hooks/useDashboardPemilih.ts, src/views/VotingOnline.tsx), then the vote. */
  async voteOnline(v: Voter): Promise<void> {
    if (this.journal.has(`voted:${v.nim}`)) return;
    const b = this.voter(v);
    await readDashboard(b, this.electionId);
    await readBallot(b, this.electionId);
    expectReply(`online vote of ${v.nim}`, await this.castOnline(v), 200);
    const retried = this.journal.has(`signing:${v.nim}`);
    if (!retried) this.journal.put(`signing:${v.nim}`, true);
    else this.journal.put(`signed-again:${v.nim}`, true); // the first upload may be stored without its row: verify allows for it
    let signed: Reply | null = null;
    try {
      signed = await this.sign(v);
    } catch (e) {
      if (!(e instanceof NoAnswerError)) throw e;
      this.journal.put(`signed-again:${v.nim}`, true);
      signed = await this.sign(v);
      if (signed.code === "SIGNATURE_EXISTS") signed = null;
    }
    if (signed && !(retried && signed.code === "SIGNATURE_EXISTS")) expectReply(`signature of ${v.nim}`, signed, 200);
    this.journal.put(`voted:${v.nim}`, true);
  }

  // ---------------------------------------------------------------- at a station

  async visitStatus(v: Voter): Promise<VisitStatus> {
    return expectReply(`visit status of ${v.nim}`, await this.voter(v).get("/voting/tps/status", { patienceMs: 60_000 }), 200).data<VisitStatus>();
  }
  scan(v: Voter, qr: string): Promise<Reply> {
    return this.voter(v).post("/tps/checkin/scan", { qr_payload: qr }, { repeatable: true, patienceMs: 120_000 });
  }
  cancelOwn(v: Voter, id: number): Promise<Reply> {
    return this.voter(v).post("/tps/checkin/cancel", { checkin_id: id }, { repeatable: true });
  }
  operator = (key: StationKey) => this.browser(operatorOf(key));
  castAtStation(v: Voter, key = keyOf(this.plan, `cast ${v.nim}`)): Promise<Reply> {
    return this.voter(v).post("/voting/tps/cast", { candidate_id: this.candidateId(v.candidate ?? 1) }, { repeatable: true, patienceMs: 120_000, headers: { "idempotency-key": key } });
  }

  /** The operator looks at the queue, as the panel does, and finds the voter in it. */
  async waiting(key: StationKey, v: Voter): Promise<Item> {
    const list = expectReply("queue of the panel", await this.operator(key).get(`${this.panel(key)}/checkins?status=OPEN`), 200).data<{ items: Item[] }>();
    const item = list.items.find((i) => i.voter.nim === v.nim);
    if (!item) throw new Error(`${v.nim} is not in the queue of station ${key}`);
    return item;
  }
  act(key: StationKey, id: number, action: "approve" | "reject" | "cancel"): Promise<Reply> {
    return this.operator(key).post(`${this.panel(key)}/checkins/${id}/${action}`, action === "reject" ? { reason: "Uji penolakan gladi bersih" } : undefined);
  }
  async checkInAndApprove(v: Voter, key: StationKey): Promise<void> {
    expectReply(`${v.nim} scans the poster`, await this.scan(v, this.poster(key)), [200, 201]);
    expectReply(`approval of ${v.nim}`, await this.act(key, (await this.waiting(key, v)).id, "approve"), 200);
  }

  /** One visit from the beginning to the vote. After an interruption it starts again: an open check-in is cancelled first. */
  async visit(v: Voter): Promise<void> {
    if (this.journal.has(`voted:${v.nim}`)) return;
    const station = v.channel as StationKey;
    if (v.visit === "no-code-yet") await this.activateAtTheDesk(v);
    await this.ensureSignedIn(v.nim);
    const before = await this.visitStatus(v);
    if (before.voter.has_voted) return void this.journal.put(`voted:${v.nim}`, true);
    if (before.checkin && ["PENDING", "APPROVED"].includes(before.checkin.status)) expectReply("cancel what was left open", await this.cancelOwn(v, before.checkin.id), 200);

    if (v.visit === "operator-scan") {
      const { payload } = expectReply(`QR of ${v.nim}`, await this.voter(v).get("/voters/me/tps/qr"), 200).data<{ payload: string }>();
      expectReply(`operator scans ${v.nim}`, await this.operator(station).post(`${this.panel(station)}/checkin/scan`, { qr_payload: payload }, { patienceMs: 120_000 }), [200, 201]);
    } else if (v.visit === "manual") {
      await this.enterByHand(v, station);
    } else if (v.visit === "rejected-first") {
      expectReply(`${v.nim} scans the poster`, await this.scan(v, this.poster(station)), 201);
      expectReply(`rejection of ${v.nim}`, await this.act(station, (await this.waiting(station, v)).id, "reject"), 200);
      await this.checkInAndApprove(v, station);
    } else if (v.visit === "cancelled-first") {
      const other = station === "A" ? "B" : "A";
      const first = expectReply(`${v.nim} scans at ${other}`, await this.scan(v, this.poster(other)), 201).data<{ checkin: { id: number } }>();
      expectReply(`${v.nim} cancels`, await this.cancelOwn(v, first.checkin.id), 200);
      await this.checkInAndApprove(v, station);
    } else if (v.visit === "withdrawn-first") {
      await this.checkInAndApprove(v, station);
      expectReply(`approval of ${v.nim} withdrawn`, await this.act(station, (await this.waiting(station, v)).id, "cancel"), 200);
      await this.enterByHand(v, station);
    } else {
      await this.checkInAndApprove(v, station);
    }

    const { checkin } = await this.visitStatus(v); // the phone's next poll
    if (checkin?.status !== "APPROVED" || checkin.tps.id !== this.tpsId(station)) throw new Error(`${v.nim}: expected an approval at ${station}, got ${checkin?.status ?? "nothing"}`);
    expectReply(`station vote of ${v.nim}`, await this.castAtStation(v), 200);
    this.journal.put(`voted:${v.nim}`, true);
  }
  private async enterByHand(v: Voter, key: StationKey): Promise<void> {
    expectReply(`operator enters ${v.nim}`, await this.operator(key).post(`${this.panel(key)}/checkin/manual`, { nim: v.nim }, { patienceMs: 120_000 }), [200, 201]);
  }
  private async activateAtTheDesk(v: Voter): Promise<void> {
    if (this.journal.has(`active:${v.nim}`)) return;
    const issued = expectReply(`code for ${v.nim}`, await this.admin.post(`/admin/voters/${this.journal.need<number>(`voter:${v.nim}`)}/reset-code`), 201).data<{ purpose: string; code: string }>();
    // RESET: the activation had worked and only its answer was lost. The code sets the password once more.
    await this.activate(v, issued.code);
  }
}

/** Requests of the dashboard page. Returns nothing: only their success and cost matter. */
export async function readDashboard(b: Browser, electionId: number): Promise<void> {
  const o = { patienceMs: 30_000 };
  expectReply("/auth/me", await b.get("/auth/me", o), 200); // the session store
  await Promise.all([b.get("/auth/me", o), b.get("/elections/current", o)]);
  expectReply("voter status", await b.get(`/voters/me/elections/${electionId}/status?_t=${Date.now()}`, o), 200);
  expectReply("phases", await b.get(`/elections/${electionId}/phases`, o), 200);
}

/** Requests of the voting page, up to the ballot on the screen. */
export async function readBallot(b: Browser, electionId: number): Promise<number[]> {
  await readDashboard(b, electionId);
  const [list] = await Promise.all([b.get(`/elections/${electionId}/candidates?page=1&limit=500`, { patienceMs: 30_000 }), b.get(`/voting/receipt?election_id=${electionId}`, { patienceMs: 30_000 })]);
  const ids = expectReply("candidates", list, 200).data<{ items: { id: number }[] }>().items.map((c) => c.id);
  await Promise.all(ids.map((id) => b.get(`/elections/${electionId}/candidates/${id}`, { patienceMs: 30_000 })));
  return ids;
}

export { sleep };
