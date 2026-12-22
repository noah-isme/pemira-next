// Fail fast at server boot (not during `next build`, which may run without runtime secrets).
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const { getServerEnv } = await import("./env/server");
  const { getClientEnv } = await import("./env/client");
  getServerEnv();
  getClientEnv();
  // Node reads UV_THREADPOOL_SIZE from the process environment when the thread pool starts (docs/auth-hashing.md).
  if (!process.env.UV_THREADPOOL_SIZE) console.warn("[env] UV_THREADPOOL_SIZE is not set: libuv uses 4 threads, password hashing may take 2 of them (set it to 6)");
}
