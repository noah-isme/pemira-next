// @vitest-environment node
// Schema tests on a disposable Docker postgres:17 container (plan step 10). Skipped unless
// PEMIRA_TEST_DOCKER=1; the container is created for this file and removed afterwards.
import { afterAll, beforeAll, describe, it } from "vitest";

import { DOCKER_SKIP_MESSAGE, dockerEnabled, startDockerPostgres, type DockerPg } from "./helpers";
import { defineLeftoverPrivilegeGuardSuite, definePrivilegeSuite } from "./privileges";
import { defineSchemaSuite } from "./suite";

if (!dockerEnabled) {
  describe("target schema on Docker postgres:17", () => {
    it.skip(DOCKER_SKIP_MESSAGE, () => {});
  });
} else {
  let pg: DockerPg | undefined;
  let databases = 0;

  beforeAll(async () => {
    pg = await startDockerPostgres();
  }, 120_000);

  afterAll(() => {
    pg?.stop();
  });

  // Each suite gets its own empty database in the same container, so both start from nothing.
  const openFresh = async () => {
    const admin = await pg!.connect();
    const name = `schema_${++databases}`;
    await admin.exec(`CREATE DATABASE ${name}`);
    await admin.close();
    return pg!.connect(name);
  };

  defineSchemaSuite("Docker postgres:17", openFresh);
  definePrivilegeSuite("Docker postgres:17", openFresh);
  defineLeftoverPrivilegeGuardSuite("Docker postgres:17", openFresh);
}
