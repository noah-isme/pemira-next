/** Driving the voter roll import (plan step 28) as the browser does: signed URL, direct upload, preview, commit. */
import { api } from "./voting";

export const importPath = (election: number, action: string) => `/admin/elections/${election}/voters/import/${action}`;
export const HEADER = "nim,name,faculty,study_program,cohort_year,email,phone,voter_type";
export const csv = (...rows: string[]) => [HEADER, ...rows].join("\n") + "\n";

/** Uploads through a signed URL; returns the object path. */
export async function upload(cookie: string, election: number, content: string | Uint8Array): Promise<string> {
  const signed = await api(cookie, "POST", importPath(election, "upload-url"));
  if (signed.status !== 201) throw new Error(`upload-url: ${signed.status} ${signed.text}`);
  const { upload_url, content_type, path } = signed.body.data;
  const put = await fetch(upload_url, { method: "PUT", headers: { "content-type": content_type }, body: content as BodyInit });
  if (!put.ok) throw new Error(`upload: ${put.status} ${await put.text()}`);
  return path;
}

export const preview = (cookie: string, election: number, path: string) => api(cookie, "POST", importPath(election, "preview"), { path });
export const commit = (cookie: string, election: number, path: string, content_hash: string) => api(cookie, "POST", importPath(election, "commit"), { path, content_hash });

/** Upload, preview and commit; the answers of the last two. */
export async function importRoll(cookie: string, election: number, content: string | Uint8Array) {
  const path = await upload(cookie, election, content);
  const p = await preview(cookie, election, path);
  if (p.status !== 200) return { path, preview: p, commit: p };
  return { path, preview: p, commit: await commit(cookie, election, path, p.body.data.content_hash) };
}

/** A digest of every row of every table, but for the named tables. */
export async function snapshot(...except: string[]): Promise<Record<string, string>> {
  const { query } = await import("@/server/db");
  const tables = await query<{ t: string }>("SELECT relname::text AS t FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY 1");
  const out: Record<string, string> = {};
  for (const { t } of tables.rows) {
    if (except.includes(t)) continue;
    out[t] = (await query<{ d: string }>(`SELECT count(*) || ':' || coalesce(md5(string_agg(x::text, E'\\n' ORDER BY x::text)), '') AS d FROM public."${t}" x`)).rows[0].d;
  }
  return out;
}
