import type { Client } from "pg";
import { openRemote, readOnly, RefusedError } from "../../db/lib/remote-cli.mjs";
import { resolveRemoteDatabase, type Env } from "../../db/lib/remote-env.mjs";
import { NIM, type Plan } from "./plan";
import type { Journal } from "./state";

/**
 * The rehearsal's only connection to the database: one READ ONLY transaction, always rolled back. Every statement runs
 * behind a savepoint, because the attacks of tests/secrecy/lib/attacks.ts expect a failed statement to fail alone.
 */
export async function withReader<T>({ rehearse, env }: { rehearse: boolean; env: Env }, fn: (c: Client) => Promise<T>): Promise<T> {
  const db = await openRemote(resolveRemoteDatabase({ rehearse, env }).session);
  try {
    const raw = db.raw as unknown as Client;
    const guarded = {
      query: async (sql: string, params?: unknown[]) => {
        await raw.query("SAVEPOINT one");
        try {
          return await raw.query(sql, params);
        } catch (e) {
          await raw.query("ROLLBACK TO SAVEPOINT one");
          throw e;
        }
      },
    } as unknown as Client;
    return await readOnly(db, () => fn(guarded));
  } finally {
    await db.close();
  }
}

export const hasElection = async (c: Client, id: number, slug: string): Promise<boolean> => (await c.query("SELECT 1 FROM elections WHERE id = $1 AND slug = $2", [id, slug])).rows.length === 1;

export type Strangers = { elections: string[]; voters: string[]; votes: number };

/** What the database holds that this rehearsal did not make. `electionId` is null while none has been made. */
export async function strangers(c: Client, plan: Pick<Plan, "slug" | "voters">, electionId: number | null): Promise<Strangers> {
  const ours = new Set(plan.voters.map((v) => v.nim));
  const elections = (await c.query("SELECT id::int, slug, name FROM elections ORDER BY id")).rows as { id: number; slug: string; name: string }[];
  const voters = ((await c.query("SELECT nim FROM voters ORDER BY nim")).rows as { nim: string }[]).map((v) => v.nim);
  const mine = elections.filter((e) => e.slug === plan.slug && (electionId === null || e.id === electionId));
  const votes = (await c.query("SELECT count(*)::int AS n FROM votes WHERE NOT election_id = ANY($1::bigint[])", [mine.map((e) => e.id)])).rows[0].n as number;
  return {
    elections: elections.filter((e) => !mine.includes(e)).map((e) => `${e.id} ${e.name}`),
    voters: voters.filter((n) => !NIM.test(n) || !ours.has(n)),
    votes,
  };
}

export async function assertOnlyOurs(c: Client, plan: Plan, journal: Journal): Promise<void> {
  const s = await strangers(c, plan, journal.get<number>("election") ?? null);
  if (s.elections.length + s.voters.length + s.votes === 0) return;
  // Counts only for the voters: they could be real people.
  throw new RefusedError(
    `the database holds data this rehearsal did not make: ${s.elections.length} election(s)${s.elections.length ? ` (${s.elections.slice(0, 5).join("; ")})` : ""}, ` +
      `${s.voters.length} voter(s), ${s.votes} vote(s). It runs only on an empty database (pnpm db:reset:remote)`,
  );
}

export type Reference = { bucket: "media" | "signatures" | "imports"; path: string };
/** Every stored object the database knows of. */
export async function storedReferences(c: Client): Promise<Reference[]> {
  const { rows } = await c.query(
    `SELECT 'media' AS bucket, storage_path AS path FROM candidate_media
     UNION ALL SELECT 'signatures', digital_signature_path FROM voter_status WHERE digital_signature_path IS NOT NULL ORDER BY 1, 2`,
  );
  return rows as Reference[];
}
