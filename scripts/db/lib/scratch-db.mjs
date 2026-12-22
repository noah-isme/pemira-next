// Disposable databases on a local Docker Postgres (drift check, integration tests, runner tests).
import { randomBytes } from "node:crypto";
import { assertLocalDatabase } from "./local-hosts.mjs";
import { openPg } from "./db.mjs";

/** Same URL with another database name. @param {string} url @param {string} dbName */
export function withDatabaseName(url, dbName) {
  const u = new URL(url);
  u.pathname = `/${dbName}`;
  return u.toString();
}

/**
 * Creates an empty database next to `serverUrl`, hands its URL to fn, and drops it afterwards.
 * @template T
 * @param {string} serverUrl any database on the server (used as the maintenance connection)
 * @param {string} prefix
 * @param {(url: string) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withScratchDatabase(serverUrl, prefix, fn) {
  const { url, drop } = await createScratchDatabase(serverUrl, prefix);
  try {
    return await fn(url);
  } finally {
    await drop();
  }
}

/** @param {string} serverUrl @param {string} prefix */
export async function createScratchDatabase(serverUrl, prefix) {
  assertLocalDatabase({ url: serverUrl, purpose: "create a scratch database" });
  const name = `${prefix}_${randomBytes(5).toString("hex")}`;
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`bad scratch database name ${name}`);
  const admin = await openPg(serverUrl);
  try {
    await admin.exec(`CREATE DATABASE ${name}`);
  } finally {
    await admin.close();
  }
  return {
    name,
    url: withDatabaseName(serverUrl, name),
    drop: async () => {
      const a = await openPg(serverUrl);
      try {
        await a.exec(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await a.close();
      }
    },
  };
}
