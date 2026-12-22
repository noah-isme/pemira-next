// @vitest-environment node
// Schema tests on in-memory PGlite (plan step 10).
import { openPglite } from "./helpers";
import { defineLeftoverPrivilegeGuardSuite, definePrivilegeSuite } from "./privileges";
import { defineSchemaSuite } from "./suite";

defineSchemaSuite("PGlite", openPglite);
definePrivilegeSuite("PGlite", openPglite);
defineLeftoverPrivilegeGuardSuite("PGlite", openPglite);
