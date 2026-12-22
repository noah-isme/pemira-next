// Keeps connection values out of everything the *:remote commands print (plan "Credentials": variable names
// only). Two layers: errors are described from their code and a redacted message (never the error object, whose
// properties may hold the host, the address or a row), and stdout/stderr pass through the same filter.
import { describeError } from "../../../src/server/preview/redact.mjs";

export { createRedactor, describeError } from "../../../src/server/preview/redact.mjs";

/** @typedef {import("../../../src/server/preview/redact.mjs").Redactor} Redactor */

/**
 * Filters process.stdout/stderr, and replaces Node's report of an uncaught error (which prints the whole error
 * object) with a redacted line and exit code 2.
 * @param {string} name command name @param {Redactor} redact
 */
export function installOutputGuard(name, redact) {
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    stream.write = /** @type {typeof stream.write} */ (
      (chunk, ...rest) => write(redact(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")), .../** @type {[]} */ (rest))
    );
  }
  for (const event of ["uncaughtException", "unhandledRejection"]) {
    process.on(event, (e) => {
      process.stderr.write(`[${name}] ${describeError(e, redact)}\n`);
      process.exit(2);
    });
  }
}
