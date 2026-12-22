import "server-only";
import { query } from "../db";

/**
 * Master data (port of pemira-api/internal/master): faculties, study programmes, lecturer and staff units and
 * positions. Read-only, public, the same for everyone. The SQL and the ordering are Go's
 * (`repository_pgx.go`); the column lists are explicit so a later column never leaks into the API.
 */
export type Faculty = { id: number; code: string; name: string; created_at: Date | null; updated_at: Date | null };
export type StudyProgram = Faculty & { faculty_id: number; level: string };
export type LecturerUnit = Faculty;
export type LecturerPosition = Faculty & { category: string };
export type StaffUnit = Faculty;
export type StaffPosition = Faculty;

export async function listFaculties(): Promise<Faculty[]> {
  return (await query<Faculty>("SELECT id, code, name, created_at, updated_at FROM faculties ORDER BY name")).rows;
}

export async function listStudyPrograms(facultyId?: number): Promise<StudyProgram[]> {
  const cols = "id, faculty_id, code, name, level, created_at, updated_at";
  const r =
    facultyId === undefined
      ? await query<StudyProgram>(`SELECT ${cols} FROM study_programs ORDER BY name`)
      : await query<StudyProgram>(`SELECT ${cols} FROM study_programs WHERE faculty_id = $1 ORDER BY name`, [facultyId]);
  return r.rows.map((p) => ({
    id: p.id,
    faculty_id: p.faculty_id,
    code: p.code,
    name: p.name,
    level: p.level,
    created_at: p.created_at,
    updated_at: p.updated_at,
  }));
}

export async function listLecturerUnits(): Promise<LecturerUnit[]> {
  return (await query<LecturerUnit>("SELECT id, code, name, created_at, updated_at FROM lecturer_units ORDER BY name")).rows;
}

export async function listLecturerPositions(category?: string): Promise<LecturerPosition[]> {
  const cols = "id, category, code, name, created_at, updated_at";
  const r =
    category === undefined
      ? await query<LecturerPosition>(`SELECT ${cols} FROM lecturer_positions ORDER BY category, name`)
      : await query<LecturerPosition>(`SELECT ${cols} FROM lecturer_positions WHERE category = $1 ORDER BY name`, [category]);
  return r.rows.map((p) => ({ id: p.id, category: p.category, code: p.code, name: p.name, created_at: p.created_at, updated_at: p.updated_at }));
}

export async function listStaffUnits(): Promise<StaffUnit[]> {
  return (await query<StaffUnit>("SELECT id, code, name, created_at, updated_at FROM staff_units ORDER BY name")).rows;
}

export async function listStaffPositions(): Promise<StaffPosition[]> {
  return (await query<StaffPosition>("SELECT id, code, name, created_at, updated_at FROM staff_positions ORDER BY name")).rows;
}

export type FacultyWithPrograms = { faculty: string; programs: string[] | null };

/**
 * `GET /meta/faculties-programs`: every faculty with "<level> <name>" of its programmes, in Go's order
 * (faculties by name, programmes by name). A faculty without programmes has `programs: null`, as Go's nil
 * slice serialises.
 */
export async function facultyProgramOptions(): Promise<FacultyWithPrograms[]> {
  const faculties = await listFaculties();
  const programs = await listStudyPrograms();
  const byFaculty = new Map<number, string[]>();
  for (const p of programs) {
    const list = byFaculty.get(p.faculty_id) ?? [];
    list.push(`${p.level} ${p.name}`);
    byFaculty.set(p.faculty_id, list);
  }
  return faculties.map((f) => ({ faculty: f.name, programs: byFaculty.get(f.id) ?? null }));
}

/** Go serialises an empty, never-appended slice as `null`; the master lists keep that. */
export const nilIfEmpty = <T>(a: T[]): T[] | null => (a.length > 0 ? a : null);

/** Cache policy of master data: it changes only by migration or admin action, and is the same for everyone. */
export const MASTER_CACHE = { sMaxAge: 300, staleWhileRevalidate: 600 } as const;
