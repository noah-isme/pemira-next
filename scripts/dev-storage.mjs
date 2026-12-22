// Which storage `pnpm dev` gives Next.js: always the local stand-in, whatever .env.local names (it may hold the
// real project's values, plan step 12), unless the shell sets PEMIRA_DEV_REMOTE_STORAGE=1.

/**
 * Runs an env-file loader that may write into process.env; `shell` is process.env as it was before.
 * @template T
 * @param {() => T} load
 * @returns {{ shell: Record<string, string | undefined>, loaded: T }}
 */
export function loadKeepingShell(load) {
  const shell = { ...process.env };
  return { shell, loaded: load() };
}

/**
 * @param {{ shell: Record<string, string | undefined>, configured: (name: string) => boolean,
 *   buckets: Record<string, { env: string, default: string }>, port: number, key: string }} o
 * @returns {{ standIn: boolean, overrides: Record<string, string>, notice: string | null }}
 */
export function devStorage({ shell, configured, buckets, port, key }) {
  const wantsRemote = shell.PEMIRA_DEV_REMOTE_STORAGE === "1";
  if (wantsRemote && configured("SUPABASE_URL") && configured("SUPABASE_SECRET_KEY")) {
    return { standIn: false, overrides: {}, notice: "WARNING: PEMIRA_DEV_REMOTE_STORAGE=1: files are read from and written to the storage named by SUPABASE_URL" };
  }
  return {
    standIn: true,
    overrides: {
      SUPABASE_URL: `http://127.0.0.1:${port}`,
      SUPABASE_SECRET_KEY: key,
      ...Object.fromEntries(Object.values(buckets).map((b) => [b.env, b.default])),
    },
    notice: wantsRemote
      ? "PEMIRA_DEV_REMOTE_STORAGE=1 needs SUPABASE_URL and SUPABASE_SECRET_KEY; using the local stand-in"
      : configured("SUPABASE_URL")
        ? "SUPABASE_* from the environment/.env files are ignored: pnpm dev uses the local storage stand-in (PEMIRA_DEV_REMOTE_STORAGE=1 opts in)"
        : null,
  };
}
