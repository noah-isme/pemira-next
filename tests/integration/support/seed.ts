import { buildTargetSeedSql } from "../../contract/seed/target";
import { connect } from "./db";

/**
 * Load the target seed (tests/contract/seed/target.ts) into this test file's database, in one transaction,
 * exactly as `pnpm db:seed` does. Returns the seeding moment (every seeded date is relative to it).
 */
export async function loadTargetSeed(now = new Date()): Promise<Date> {
  const sql = await buildTargetSeedSql(now);
  const c = await connect();
  try {
    await c.query("BEGIN");
    await c.query(sql);
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await c.end();
  }
  return now;
}
