import fs from "node:fs";
import path from "node:path";
import { RefusedError } from "../../db/lib/remote-cli.mjs";
import { Budget } from "./budget";
import { outsideProject, readJson, writeJson } from "./files";
import type { Plan } from "./plan";

/**
 * The state directory, mode 700 and outside the project: it holds activation codes, cookies and generated passwords.
 *
 *   budget.json       what all passes together have used (./budget.ts)
 *   lock              the process that is using it
 *   current           name of the present pass
 *   pass-1/           plan.json, roll.csv, photos, journal.jsonl, metrics.jsonl, exports
 */
export function openRoot(given: string, create: boolean): string {
  const root = outsideProject(given, "state");
  if (!fs.existsSync(root)) {
    if (!create) throw new RefusedError("--state: no such directory; start with rehearsal:prepare");
    fs.mkdirSync(root, { mode: 0o700 });
  }
  const s = fs.statSync(root);
  if (!s.isDirectory()) throw new RefusedError("--state is not a directory");
  if ((s.mode & 0o077) !== 0) throw new RefusedError("--state must have mode 700: it holds activation codes and cookies");
  return root;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** One command at a time, since the counters are kept in memory. Returns what gives the lock back. */
export function lock(root: string): () => void {
  const file = path.join(root, "lock");
  const pid = fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0;
  if (pid > 0 && alive(pid)) throw new RefusedError(`another rehearsal command (process ${pid}) is using this state directory`);
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, String(process.pid), { mode: 0o600, flag: "wx" });
  return () => fs.rmSync(file, { force: true });
}

/** Facts by name, one line each, appended at once: what a killed process had finished is still known. */
export class Journal {
  private readonly facts = new Map<string, unknown>();
  constructor(private readonly file: string) {
    if (!fs.existsSync(file)) return;
    const text = fs.readFileSync(file, "utf8");
    const lines = text.split("\n");
    const torn = lines.pop(); // what follows the last line break: nothing, or a line cut off by a kill
    if (torn) fs.truncateSync(file, Buffer.byteLength(text) - Buffer.byteLength(torn));
    for (const line of lines) {
      const [k, v] = JSON.parse(line) as [string, unknown];
      this.facts.set(k, v);
    }
  }
  has(key: string): boolean {
    return this.facts.has(key);
  }
  get<T>(key: string): T | undefined {
    return this.facts.get(key) as T | undefined;
  }
  need<T>(key: string): T {
    if (!this.facts.has(key)) throw new RefusedError(`the state has no "${key}" yet: an earlier phase has not run`);
    return this.facts.get(key) as T;
  }
  put<T>(key: string, value: T): T {
    fs.appendFileSync(this.file, `${JSON.stringify([key, value])}\n`, { mode: 0o600 });
    this.facts.set(key, value);
    return value;
  }
  /** Runs `make` once; afterwards, also in a later process, its result is only looked up. */
  async once<T>(key: string, make: () => Promise<T>): Promise<T> {
    return this.has(key) ? (this.get(key) as T) : this.put(key, await make());
  }
  under<T>(prefix: string): [string, T][] {
    return [...this.facts].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v as T]);
  }
}

export type Pass = { root: string; dir: string; plan: Plan; journal: Journal; budget: Budget; file: (name: string) => string };

const currentFile = (root: string) => path.join(root, "current");
export const currentPass = (root: string): string | null => (fs.existsSync(currentFile(root)) ? path.join(root, fs.readFileSync(currentFile(root), "utf8").trim()) : null);

export function openPass(root: string): Pass {
  const dir = currentPass(root);
  if (!dir || !fs.existsSync(path.join(dir, "plan.json"))) throw new RefusedError("nothing is prepared in this state directory; start with rehearsal:prepare");
  const file = (name: string) => path.join(dir, name);
  return { root, dir, plan: readJson<Plan>(file("plan.json")), journal: new Journal(file("journal.jsonl")), budget: new Budget(path.join(root, "budget.json")), file };
}

/** Makes the folder of the next pass; it counts as the present one only when `fill` has written everything. */
export function newPass(root: string, fill: (dir: string) => void): string {
  const n = 1 + Math.max(0, ...fs.readdirSync(root).map((f) => Number(/^pass-(\d+)$/.exec(f)?.[1] ?? 0)));
  const dir = path.join(root, `pass-${n}`);
  fs.mkdirSync(dir, { mode: 0o700 });
  fill(dir);
  fs.writeFileSync(`${currentFile(root)}.next`, `pass-${n}`, { mode: 0o600 });
  fs.renameSync(`${currentFile(root)}.next`, currentFile(root));
  return dir;
}

export { writeJson };
