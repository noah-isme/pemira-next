/** The CSV format of the voter roll import (docs/import-format.md). */
import { describe, expect, test } from "vitest";
import { MAX_BYTES, MAX_ROWS, readRollFile, templateCsv } from "../roll/import-file";

const HEADER = "nim,name,faculty,study_program,cohort_year,email,phone,voter_type";
const bytes = (s: string) => new TextEncoder().encode(s);
const read = (...lines: string[]) => readRollFile(bytes([HEADER, ...lines].join("\n")));
const refusal = (input: string | Uint8Array): { status?: number; code?: string; message?: string; details?: unknown } => {
  try {
    readRollFile(typeof input === "string" ? bytes(input) : input);
  } catch (e) {
    return e as { code: string };
  }
  throw new Error("the file was accepted");
};
const reasonsOf = (line: string) => {
  const f = read(line);
  return [...f.unreadable, ...f.rows].flatMap((r) => r.reasons);
};

describe("a file that is read", () => {
  test.each([[","], [";"]])("delimiter %s, detected from the header; quoted delimiters, quotes and line breaks", (d) => {
    const lines = [
      ["nim", "name", "faculty", "study_program", "cohort_year"],
      ["001", `"Sari${d} S.Kom, M.T; ""Ani"""`, '"Fakultas\r\nTeknik"', "Informatika", "2022"],
      ["002", "Budi", "", "", "2023"],
    ];
    for (const eol of ["\n", "\r\n", "\r"]) {
      const f = readRollFile(bytes(lines.map((l) => l.join(d)).join(eol) + eol));
      expect(f).toMatchObject({ delimiter: d, totalRows: 2, superseded: [], unreadable: [], ignoredColumns: [] });
      expect(f.rows[0]).toMatchObject({ row: 2, reasons: [], voter: { nim: "001", name: `Sari${d} S.Kom, M.T; "Ani"`, facultyName: "Fakultas Teknik", cohortYear: 2022, voterType: "STUDENT" } });
      expect(f.rows[1]).toMatchObject({ row: 3, voter: { nim: "002", facultyName: undefined, studyProgramName: undefined, email: undefined, phone: undefined } });
    }
  });

  test("line endings may be mixed, the last line may be unterminated", () => {
    const f = readRollFile(bytes('nim,name,faculty,study_program,cohort_year\n1,"A",F,P,2022\r\n2,"B",F,P,2022\n3,C,F,P,2022'));
    expect(f.rows.map((r) => r.voter.name)).toEqual(["A", "B", "C"]);
  });

  test("byte-order mark, header in any case and order, unknown columns named, non-ASCII names, leading zeros", () => {
    const f = readRollFile(bytes("\ufeffCohort_Year, NAME ,Catatan,NIM,Faculty,STUDY_PROGRAM,\n2021,Žoë Ünal 李雷,x,00012,Fakultas Çontoh,P,\n"));
    expect(f.ignoredColumns).toEqual(["Catatan", "(kolom 7)"]);
    expect(f.rows[0].voter).toMatchObject({ nim: "00012", name: "Žoë Ünal 李雷", facultyName: "Fakultas Çontoh", cohortYear: 2021 });
  });

  test("blank rows are skipped but keep the row numbers of the spreadsheet", () => {
    const f = read("1,A,F,P,2022,,,", "", ",,,,,,,", "2,B,F,P,2022,,,", "x y,C,F,P,2022,,,");
    expect(f.totalRows).toBe(3);
    expect(f.rows.map((r) => r.row)).toEqual([2, 5]);
    expect(f.unreadable).toEqual([{ row: 6, nim: "x y", reasons: ["NIM_INVALID"] }]);
  });

  test("a repeated identifier: the last row wins, even a bad one; surrounding spaces make no other voter", () => {
    const f = read("10,Lama,F,P,2022,,,", '" 10 ",Tengah,F,P,2022,,,', "11,A,F,P,2022,,,", "10 ,Baru,F,P,2022,,,", "11,A,F,P,dua,,,");
    expect(f.superseded).toEqual([2, 3, 4]);
    expect(f.rows).toMatchObject([
      { row: 5, reasons: [], voter: { nim: "10", name: "Baru" } },
      { row: 6, reasons: ["COHORT_INVALID"] },
    ]);
    expect(f.totalRows).toBe(f.superseded.length + f.unreadable.length + f.rows.length);
  });

  test("a spreadsheet may leave out trailing blank cells: the row may end after the last required column", () => {
    const rows = Array.from({ length: 40 }, (_, i) => `${i};Nama;F;P;2022${i < 15 ? ";;;" : ""}`);
    expect(readRollFile(bytes(`${templateCsv()}${rows.join("\r\n")}`))).toMatchObject({ totalRows: 40, unreadable: [], rows: { length: 40 } });
    expect(read("1,A,F,P,2022,a@example.test").rows[0]).toMatchObject({ reasons: [], email: "a@example.test", voter: { phone: undefined } });
    // The last required column stands at the end here, so nothing may be missing.
    const last = readRollFile(bytes("nim,name,email,faculty,cohort_year,study_program\n1,A,,F,2022,P\n2,B,,F,2022"));
    expect(last).toMatchObject({ rows: [{ row: 2, reasons: [] }], unreadable: [{ row: 3, reasons: ["COLUMN_COUNT"] }] });
  });

  test("a line break inside a cell is pointed out: stray quotes can swallow whole rows", () => {
    const f = read('1,"Sari,F,P,2022,,,', "2,Budi,F,P,2022,,,", '3,Andi",F,P,2022,,,', "4,Dewi,F,P,2022,,,");
    expect(f.rows.map((r) => [r.row, r.nim])).toEqual([[2, "1"], [3, "4"]]);
    expect(f.multiline).toEqual([2]);
  });

  test("a formula-like name stays text", () => {
    expect(read("1,=1+1,F,P,2022,,,").rows[0]).toMatchObject({ reasons: [], voter: { name: "=1+1" } });
  });

  test("the template is a header this reader accepts", () => {
    const f = readRollFile(bytes(`${templateCsv()}1;A;F;P;2022;a@example.test;0812;lecturer\r\n`));
    expect(f).toMatchObject({ delimiter: ";", ignoredColumns: [], rows: [{ reasons: [], voter: { voterType: "LECTURER", phone: "0812" } }] });
    expect(refusal(templateCsv())).toMatchObject({ status: 422, code: "IMPORT_EMPTY" });
  });
});

describe("a row that is refused, with its reason", () => {
  test.each([
    ["2.02E+09,A,F,P,2022,,,", "NIM_SCIENTIFIC"],
    ['"2,02E+09",A,F,P,2022,,,', "NIM_SCIENTIFIC"],
    ["2E9,A,F,P,2022,,,", "NIM_SCIENTIFIC"],
    [",A,F,P,2022,,,", "NIM_REQUIRED"],
    ["'001,A,F,P,2022,,,", "NIM_INVALID"],
    ["=1+1,A,F,P,2022,,,", "NIM_INVALID"],
    [`${"1".repeat(51)},A,F,P,2022,,,`, "NIM_INVALID"],
    ["1,A,F,P", "COLUMN_COUNT"],
    ["1,A,F,P,2022,,,,", "COLUMN_COUNT"],
    ["1,A, S.Kom,F,P,2022,,,", "COLUMN_COUNT"],
    ["1, ,F,P,2022,,,", "NAME_REQUIRED"],
    [`1,${"A".repeat(256)},F,P,2022,,,`, "NAME_INVALID"],
    ["1,Bud\ufffd,F,P,2022,,,", "NAME_INVALID"],
    [`1,A,${"F".repeat(256)},P,2022,,,`, "FACULTY_INVALID"],
    [`1,A,F,${"P".repeat(256)},2022,,,`, "STUDY_PROGRAM_INVALID"],
    ["1,A,F,P,,,,", "COHORT_REQUIRED"],
    ["1,A,F,P,22,,,", "COHORT_INVALID"],
    ["1,A,F,P,1899,,,", "COHORT_INVALID"],
    ["1,A,F,P,2022,bukan-email,,", "EMAIL_INVALID"],
    ["1,A,F,P,2022,a b@example.test,,", "EMAIL_INVALID"],
    ["1,A,F,P,2022,,6.28E+12,", "PHONE_INVALID"],
    [`1,A,F,P,2022,,${"0".repeat(21)},`, "PHONE_INVALID"],
    ["1,A,F,P,2022,,,DOSEN", "VOTER_TYPE_INVALID"],
  ])("%j: %s", (line, reason) => {
    expect(reasonsOf(line)).toEqual([reason]);
  });

  test("a lecturer or staff member needs no cohort", () => {
    expect(reasonsOf("1,A,F,,,,,lecturer")).toEqual([]);
    expect(reasonsOf("1,A,F,,,,,STAFF")).toEqual([]);
  });

  test("identifiers that differ only by case are both refused", () => {
    expect(read("ab1,A,F,P,2022,,,", "AB1,B,F,P,2022,,,").rows.map((r) => r.reasons)).toEqual([["NIM_CASE"], ["NIM_CASE"]]);
  });
});

describe("a file that is refused as a whole", () => {
  test("Windows-1252 and UTF-16, with the instruction to save as UTF-8", () => {
    const latin = Buffer.from("nim,name,faculty,study_program,cohort_year\n1,Zoë,F,P,2022\n", "latin1");
    expect(refusal(latin)).toMatchObject({ status: 422, code: "IMPORT_ENCODING", message: expect.stringContaining("CSV UTF-8") });
    expect(refusal(Buffer.from(`\ufeff${HEADER}\n`, "utf16le"))).toMatchObject({ code: "IMPORT_ENCODING" });
    expect(refusal(Buffer.from(`${HEADER}\n`, "utf16le"))).toMatchObject({ code: "IMPORT_ENCODING" });
  });

  test("empty, header only, missing or repeated column, stray quote", () => {
    for (const empty of ["", "\ufeff", " \r\n\n", HEADER, `${HEADER}\n\n,,,,,,,\n`]) expect(refusal(empty)).toMatchObject({ status: 422, code: "IMPORT_EMPTY" });
    expect(refusal("nim;name;faculty;cohort_year\n1;A;F;2022\n")).toMatchObject({ status: 422, code: "IMPORT_HEADER", details: { missing: ["study_program"] } });
    expect(refusal("nim\tname\tfaculty\tstudy_program\tcohort_year\n")).toMatchObject({ code: "IMPORT_HEADER" });
    expect(refusal(`${HEADER},NIM\n`)).toMatchObject({ code: "IMPORT_HEADER", details: { duplicate: "nim" } });
    expect(refusal(`${HEADER}\n1,"A,F,P,2022,,,\n2,B,F,P,2022,,,\n`)).toMatchObject({ status: 422, code: "IMPORT_CSV" });
    expect(refusal(`${HEADER}\n1,A "B" C,F,P,2022,,,\n`)).toMatchObject({ code: "IMPORT_CSV", details: { line: 2 } });
  });

  test("over 10 MB, or over the row limit; exactly the limit is read", () => {
    expect(refusal(new Uint8Array(MAX_BYTES + 1).fill(0x61))).toMatchObject({ status: 413, code: "IMPORT_TOO_LARGE" });
    const rows = Array.from({ length: MAX_ROWS }, (_, i) => `${i},A,F,P,2022,,,`);
    expect(read(...rows).rows).toHaveLength(MAX_ROWS);
    expect(refusal([HEADER, ...rows, "x,A,F,P,2022,,,"].join("\n"))).toMatchObject({ status: 422, code: "IMPORT_TOO_MANY_ROWS" });
    expect(refusal(HEADER + "\n".repeat(MAX_BYTES - 100))).toMatchObject({ code: "IMPORT_TOO_MANY_ROWS" });
  }, 60_000);
});
