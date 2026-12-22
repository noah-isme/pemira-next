import "server-only";
import type { Tx } from "../db";

/**
 * Codes of faculties, programmes and units from their names. The voter form and the import know names only, while
 * the identity rows and their triggers work on codes.
 */
export type VoterType = "STUDENT" | "LECTURER" | "STAFF";
type Unit = { code: string; name: string };
export type Units = { faculties: Unit[]; lecturerUnits: Unit[]; staffUnits: Unit[]; programs: (Unit & { faculty: string })[] };

export async function loadUnits(tx: Tx): Promise<Units> {
  const { rows } = await tx.query<Unit & { kind: string; faculty: string }>(
    `SELECT 'faculty' AS kind, code, name, '' AS faculty FROM faculties
     UNION ALL SELECT 'lecturer', code, name, '' FROM lecturer_units
     UNION ALL SELECT 'staff', code, name, '' FROM staff_units
     UNION ALL SELECT 'program', p.code, p.name, f.code FROM study_programs p JOIN faculties f ON f.id = p.faculty_id`,
  );
  const of = (kind: string) => rows.filter((r) => r.kind === kind);
  return { faculties: of("faculty"), lecturerUnits: of("lecturer"), staffUnits: of("staff"), programs: of("program") };
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export function facultyCodeOf(units: Units, type: VoterType, name: string): string | null {
  const own = type === "LECTURER" ? units.lecturerUnits : type === "STAFF" ? units.staffUnits : [];
  return [...units.faculties, ...own].find((u) => same(u.name, name))?.code ?? null;
}

/** The programme's code, or null when the name is unknown or belongs to several faculties and none is given. */
export function programCodeOf(units: Units, facultyCode: string | null, name: string): string | null {
  const hits = units.programs.filter((p) => same(p.name, name) && (facultyCode === null || p.faculty === facultyCode));
  return hits.length === 1 ? hits[0].code : null;
}
