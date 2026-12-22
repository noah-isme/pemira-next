// `server-only` resolves to its empty build, as it does under Next's `react-server` condition. Installed by
// scripts/db/seed.mjs before it loads the TypeScript target seed, which hashes the fixture password with the
// app's own server module (src/server/auth/password.ts imports "server-only"). tsx loads that file as
// CommonJS, so the synchronous in-thread hooks (`module.registerHooks`, Node >= 22.15) are used: they apply
// to `require` as well as `import`. Only for these local tools; Next and vitest have their own handling.
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const EMPTY = pathToFileURL(path.join(root, "node_modules/server-only/empty.js")).href;

let installed = false;
export function installServerOnlyStub() {
  if (installed) return;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "server-only") return { url: EMPTY, format: "commonjs", shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  installed = true;
}
