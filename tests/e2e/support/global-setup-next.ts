import { down, up } from "./stack-next";

/** Next-mode stack; the returned function is Playwright's global teardown. E2E_KEEP_STACK=1 leaves it running. */
export default async function globalSetup() {
  await up();
  return async () => {
    if (process.env.E2E_KEEP_STACK === "1") {
      console.log("[e2e-next-stack] E2E_KEEP_STACK=1: leaving the stack running (stop with: pnpm exec tsx tests/e2e/support/stack-next.ts down)");
      return;
    }
    await down();
  };
}
