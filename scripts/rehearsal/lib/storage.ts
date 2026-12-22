import { RefusedError } from "../../db/lib/remote-cli.mjs";
import { keyHeaders, resolveKey, resolveRemoteApi, type Env } from "../../db/lib/remote-env.mjs";
import { bucketSpecs } from "../../db/lib/storage-admin.mjs";
import type { Journal } from "./state";

export type Bucket = { role: string; name: string };
export type StoredObject = { role: string; path: string; bytes: number };

/** The user's own bucket, from before this app. No request of the rehearsal may name it. */
export const FORBIDDEN_BUCKET = "pemira";

/** The app's four buckets by the names the environment gives them. */
export function appBuckets(env: Env): Bucket[] {
  const buckets = bucketSpecs(env).map(({ role, name }) => ({ role, name }));
  if (buckets.some((b) => b.name === FORBIDDEN_BUCKET)) throw new RefusedError(`a SUPABASE_*_BUCKET variable names the bucket "${FORBIDDEN_BUCKET}", which is not the app's`);
  return buckets;
}

/** The names the app gives its objects (src/server/candidate/media.ts, voting/signature.ts, roll/import.ts). */
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const NAMING: Record<string, (electionId: number, candidateIds: readonly number[]) => RegExp> = {
  media: (_e, candidates) => new RegExp(`^candidates/(?:${candidates.join("|") || "(?!)"})/profile_[0-9a-f]{10}\\.png$`),
  signatures: (e) => new RegExp(`^${e}/${UUID}\\.png$`),
  imports: (e) => new RegExp(`^elections/${e}/${UUID}\\.csv$`),
};

export type Manifest = { electionId: number | null; candidateIds: number[]; objects: string[] };
const nameIn = (o: Pick<StoredObject, "role" | "path">) => `${o.role}/${o.path}`;

/**
 * The rehearsal's own object: written down in its manifest AND named as the app names an object of its election. The name
 * alone would not do, since after a reset a real election can get the same id; the manifest alone could be edited.
 */
export const isOwn = (o: Pick<StoredObject, "role" | "path">, m: Manifest): boolean => m.objects.includes(nameIn(o)) && hasOwnName(o, m);
/** Named as an object of the rehearsal's election. Enough only where nothing else can have been stored: see `unrecorded`. */
const hasOwnName = (o: Pick<StoredObject, "role" | "path">, m: Manifest): boolean => m.electionId !== null && Boolean(NAMING[o.role]?.(m.electionId, m.candidateIds).test(o.path));

/** Journal key: the pass began, before it had an election, with buckets that held nothing. */
export const BEGAN_EMPTY = "buckets-began-empty";
/**
 * Objects a killed command did not write down, or that were stored without their row. The name is proof here because the
 * pass began with empty buckets and its election is the only one in the database now: no other can have stored them.
 */
export const unrecorded = (objects: readonly StoredObject[], m: Manifest, began: boolean, electionIsThere: boolean) =>
  began && electionIsThere ? objects.filter((o) => hasOwnName(o, m) && !isOwn(o, m)) : [];
export const divide = (objects: readonly StoredObject[], m: Manifest) => ({ own: objects.filter((o) => isOwn(o, m)), foreign: objects.filter((o) => !isOwn(o, m)) });

/** What the journal says this pass has stored. */
export const manifestOf = (j: Journal): Manifest => ({
  electionId: j.get<number>("election") ?? null,
  candidateIds: j.under<number>("candidate:").map(([, id]) => id),
  objects: j.under<true>("object:").map(([k]) => k),
});
export function record(j: Journal, o: Pick<StoredObject, "role" | "path">): void {
  if (!j.has(`object:${nameIn(o)}`)) j.put(`object:${nameIn(o)}`, true);
}

type Listed = { name: string; id: string | null; metadata: { size?: number } | null };
const PAGE = 1000;

export class StorageAdmin {
  readonly buckets: Bucket[];
  private readonly url: string;
  private readonly key: string;
  constructor({ rehearse, env }: { rehearse: boolean; env: Env }) {
    this.buckets = appBuckets(env);
    this.url = resolveRemoteApi({ rehearse, env }).url;
    this.key = resolveKey(env, "SUPABASE_SECRET_KEY", rehearse);
  }

  /** Never follows a redirect: `fetch` would send the secret key, a header of its own name, to the other host. */
  private async call(method: string, path: string, body: unknown): Promise<unknown> {
    const res = await fetch(`${this.url}/storage/v1/object${path}`, {
      method, headers: { ...keyHeaders(this.key), "content-type": "application/json" }, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`storage ${method} answered ${res.status}`);
    return res.json();
  }

  /** Every object of the app's buckets, folder by folder. */
  async list(): Promise<StoredObject[]> {
    const out: StoredObject[] = [];
    for (const b of this.buckets) {
      const walk = async (prefix: string): Promise<void> => {
        for (let offset = 0; ; offset += PAGE) {
          const page = (await this.call("POST", `/list/${encodeURIComponent(b.name)}`, { prefix, limit: PAGE, offset, sortBy: { column: "name", order: "asc" } })) as Listed[];
          for (const x of page) {
            const path = prefix ? `${prefix}/${x.name}` : x.name;
            if (x.id === null) await walk(path);
            else out.push({ role: b.role, path, bytes: Number(x.metadata?.size ?? 0) });
          }
          if (page.length < PAGE) return;
        }
      };
      await walk("");
    }
    return out;
  }

  /** Deletes exactly these objects, each checked against the manifest once more. */
  async remove(objects: readonly StoredObject[], m: Manifest): Promise<number> {
    let removed = 0;
    for (const b of this.buckets) {
      const paths = objects.filter((o) => o.role === b.role).map((o) => o.path);
      if (paths.some((p) => !isOwn({ role: b.role, path: p }, m))) throw new RefusedError("an object that is not the rehearsal's own was about to be deleted");
      for (let i = 0; i < paths.length; i += 100) {
        removed += ((await this.call("DELETE", `/${encodeURIComponent(b.name)}`, { prefixes: paths.slice(i, i + 100) })) as unknown[]).length;
      }
    }
    return removed;
  }
}
