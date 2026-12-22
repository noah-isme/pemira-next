/**
 * Once per run, before the test files: on Docker, create the API roles of db/local/roles.sql on the server.
 * Roles are cluster-wide, so parallel test files bootstrapping their scratch databases at the same moment would
 * race on CREATE ROLE; after this, each file's bootstrap only grants (per database).
 */
import fs from "node:fs";
import { openPg, rolesFile } from "../../../scripts/db/lib/db.mjs";
import { resolveTestDatabase } from "../../../scripts/db/lib/test-db.mjs";

export default async function setup() {
  const choice = resolveTestDatabase(process.env);
  if (choice.engine !== "docker" || !fs.existsSync(rolesFile)) return;
  const c = await openPg(choice.serverUrl);
  try {
    await c.exec(fs.readFileSync(rolesFile, "utf8"));
  } finally {
    await c.close();
  }
}
