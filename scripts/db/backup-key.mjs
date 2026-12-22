#!/usr/bin/env node
// pnpm db:backup:key --out <new file outside the project folder>                no database, no network
//
// Makes the key pair of the backups (age, X25519). <file> gets the private key (mode 600) in the format of
// age-keygen, so `age -d -i <file>` works too; <file>.pub gets the public key, which is all a backup needs.
// Only the public key is printed.
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { generateX25519Identity, identityToRecipient } from "age-encryption";
import { newPathOutsideProject } from "./lib/backup-format.mjs";
import { parseArgs } from "./lib/db.mjs";
import { RefusedError } from "./lib/remote-cli.mjs";

/** @param {string} out */
export async function makeBackupKey(out) {
  const file = newPathOutsideProject(out, "--out");
  const pub = newPathOutsideProject(`${out}.pub`, "--out (.pub)");
  const identity = await generateX25519Identity();
  const recipient = await identityToRecipient(identity);
  fs.writeFileSync(file, `# public key: ${recipient}\n${identity}\n`, { mode: 0o600, flag: "wx" });
  fs.writeFileSync(pub, `${recipient}\n`, { flag: "wx" });
  return { file, pub, recipient };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { opts, rest } = parseArgs(process.argv.slice(2));
    if (rest.length > 0 || typeof opts.out !== "string" || Object.keys(opts).length !== 1) {
      throw new RefusedError("usage: pnpm db:backup:key --out <new file outside the project folder>");
    }
    const k = await makeBackupKey(opts.out);
    console.log(`[db:backup:key] private key (keep it secret, keep two copies): ${k.file}`);
    console.log(`[db:backup:key] public key, for --recipient-file: ${k.pub}`);
    console.log(`[db:backup:key] public key: ${k.recipient}`);
  } catch (e) {
    console.error(`[db:backup:key] ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = e instanceof RefusedError ? 3 : 2;
  }
}
