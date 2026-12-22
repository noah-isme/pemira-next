import fs from "node:fs";
import path from "node:path";
import { projectRoot } from "../../db/lib/db.mjs";
import { RefusedError } from "../../db/lib/remote-cli.mjs";

/** Replaces the file in one step, so a killed process leaves the old or the new one. */
export function writeJson(file: string, value: unknown): void {
  const next = `${file}.next`;
  fs.writeFileSync(next, JSON.stringify(value, null, 1), { mode: 0o600 });
  fs.renameSync(next, file);
}
export const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(file, "utf8")) as T;

/** An absolute path whose real place is outside the project (and the folder around it), not even through a link. */
export function outsideProject(given: string, option: string): string {
  if (!path.isAbsolute(given)) throw new RefusedError(`--${option} must be an absolute path`);
  let parent: string;
  try {
    parent = fs.realpathSync(path.dirname(given));
  } catch {
    throw new RefusedError(`--${option}: the folder around it does not exist`);
  }
  const plain = path.join(parent, path.basename(given));
  const real = fs.existsSync(plain) ? fs.realpathSync(plain) : plain;
  const inside = path.relative(fs.realpathSync(path.dirname(projectRoot)), real);
  if (!inside.startsWith("..") && !path.isAbsolute(inside)) throw new RefusedError(`--${option} must be outside the project folder`);
  return real;
}

/** A secret handed over in a file, which nobody else may read. Never printed. */
export function readSecretFile(given: string, option: string): string {
  const file = outsideProject(given, option);
  if (!fs.existsSync(file)) throw new RefusedError(`--${option}: no such file`);
  if ((fs.statSync(file).mode & 0o077) !== 0) throw new RefusedError(`--${option}: other users may read the file; chmod 600 it`);
  const value = fs.readFileSync(file, "utf8").trim();
  if (!value || /[\r\n]/.test(value)) throw new RefusedError(`--${option}: the file must hold one line`);
  return value;
}
