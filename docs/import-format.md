# Voter roll import: file format and behaviour

Implemented in `src/server/roll/import-file.ts` (reading the file) and `src/server/roll/import.ts` (preview, commit).
A change to one of them changes this document. Decisions: `.plans/nextjs-rewrite.md`, "Voter roll import".

## The file

- **CSV only**, at most 10 MB and 20,000 data rows. A larger roll is split into several files: an import never removes
  anyone, so the parts can be imported one after the other. At most 100,000 lines, blank ones included.
- **UTF-8**, with or without a byte-order mark. Anything else (Windows-1252, UTF-16, an XLSX file) is refused with the
  instruction to save as "CSV UTF-8". The encoding is never guessed.
- **Delimiter**: comma or semicolon, whichever splits the header row into more columns.
- **Quoting**: a value that contains the delimiter, a quote or a line break is enclosed in double quotes; a quote inside
  it is doubled. A stray quote makes the whole file unreadable. Two stray quotes can instead join several rows into one
  cell, so every row with a line break inside a cell is named in the preview (`warnings.multiline_rows`): check that no
  voter disappeared into it.
- **Row 1 is the header.** Names are matched without regard to case, surrounding spaces or order. A missing required
  column, or a known column that appears twice, refuses the file. Unknown columns are ignored and named in the preview
  (`warnings.ignored_columns`).
- **Short rows.** Spreadsheets leave out trailing blank cells, so a row may end anywhere after the last required column;
  what is missing counts as blank.
- Row numbers in every answer are those a spreadsheet shows. Blank rows are skipped and not counted.

| Column | Header | Cell |
|---|---|---|
| `nim` | required | Required. NIM, NIDN or NIP: letters, digits and `. _ / -`, starting with a letter or digit, at most 50 characters. Leading zeros are kept |
| `name` | required | Required, at most 255 characters |
| `faculty` | required | Name of the faculty (or unit), at most 255 characters |
| `study_program` | required | Name of the study programme, at most 255 characters |
| `cohort_year` | required | Four digits, 1900 to 2200. Required for students |
| `email` | optional | An address in ASCII, at most 255 characters |
| `phone` | optional | At most 20 characters |
| `voter_type` | optional | `STUDENT` (also when blank), `LECTURER` or `STAFF`, in any case |

- Spaces around a value are removed; a line break or tab inside one becomes a space. Values are stored as text: a name
  like `=1+1` stays exactly that.
- A blank optional cell means "not given": a new voter has no such value, an existing one keeps theirs. An import cannot
  clear a field; the edit form can.
- A faculty or programme whose name is not in the master data is stored without a code and named in the preview
  (`warnings.unknown_faculties`, `warnings.unknown_study_programs`).

## Rows that are refused

The other rows can still be committed. Each refused row is listed with its number and reasons, in the preview and again
in the result of the commit.

- The row has more cells than the header, or ends before the last required column (`COLUMN_COUNT`).
- The identifier is missing, does not follow the pattern, or is in scientific notation (`2,02E+09`): a spreadsheet has
  destroyed the number, and the original must be entered again in a column formatted as text. An identifier that really
  looks like that (`2E9`) can be added with the form. A phone number in scientific notation is refused too.
- Another account's username is the same identifier, in any case (an admin, for example), or the file spells one
  identifier in two cases.
- The email appears for two voters of the file (both rows are refused), or belongs to another account. A known voter who
  has no account yet, and whose email cell is blank, counts with the stored address.
- Any other cell breaks the rule of its column.

**Repeated identifiers.** After spaces are removed, the last row of an identifier is the one that counts. Earlier ones
are `superseded_rows`: listed, neither imported nor refused, and not checked further. If the last one is refused, the
voter is not imported from an earlier row. A row whose cell count or identifier is wrong does not supersede anything.
`total_rows` = new + updated + unchanged + superseded + refused.

## What a commit does

All accepted rows in one transaction, or nothing:

- **Not on this election's roll:** enrolled through `enrolVoters`: voter, identity row, enrolment (`PENDING`, `ONLINE`),
  eligible status, and an account without a password, which cannot sign in until it is activated.
- **Known from another election, not on this roll:** enrolled here with the existing account. The file's values overwrite
  the voter's identity data, and that data is **shared by all elections**: the change shows in the other election too.
  The preview counts such voters (`known_voters`, a part of `new_voters`), counts those whose data would change
  (`overwritten_voters`) and lists them with old and new values. The counts are in the result and the audit row as well.
- **Already on the roll:** only name, faculty, programme, cohort, email and phone in `voters`, and the identity row that
  mirrors them, change (for every election the voter belongs to). Voter type (`warnings.voter_type_kept`), enrolment status, preferred method and station,
  `has_voted`, blacklist, password, activation, codes, and the account's own name and email stay.
- **On the roll but not in the file:** nothing. Removing a voter is a separate, deliberate action.
- Details that only the identity row has (a lecturer's unit, for example) are kept, and copied to the voter when another
  faculty, programme or cohort value of theirs changes.
- The same file a second time changes nothing.
- Refused once voting has ended (409 `VOTING_ENDED`). Allowed while voting is open.

**Locks.** The transaction takes the election's roll lock and `FOR KEY SHARE` on the election. Two imports into one
election run one after the other, and closing the election waits for a running import. An import and a cast never wait
for each other: the import locks no `voter_status` or account row, and it does not even offer an existing
`voter_status` row for insertion, because the conflict check of `INSERT ... ON CONFLICT DO NOTHING` waits for a cast
that has updated the row and not committed. Two elections adding the same new person at once: the second waits, starts
over, and then treats the person as known. Its blank cells and its voter type therefore change nothing; its other values
follow the rule for known voters above: they overwrite the first one's and are counted in `overwritten_voters`.

## Endpoints

All under `/api/v1/admin/elections/{electionID}/voters/import`, for ADMIN and SUPER_ADMIN.

1. `GET /template`: the header row as CSV (semicolons, byte-order mark). No example row: left in place, it would be enrolled.
2. `POST /upload-url`: 201 `{path, upload_url, method, content_type, max_bytes}`. The browser sends the file to
   `upload_url` with PUT and `Content-Type: text/csv`, whatever type the browser reports. The path is random, under
   `elections/{electionID}/` of the private import bucket, and the URL works for that path only.
3. `POST /preview` `{path}`: `{content_hash, summary, new_voters, overwritten_voters, updated_voters, superseded_rows, rejected_rows, reasons, warnings}`.
   Runs in a read-only transaction. The three voter lists hold the first 100 each, the last two with old and new values;
   the counts in `summary` are complete. `voter_type` is the type that will be stored, which for a known voter is the
   present one. `reasons` holds the text for each reason code used.
4. `POST /commit` `{path, content_hash}`: `{content_hash, summary, superseded_rows, rejected_rows, reasons, warnings}`.
   The file is checked again against the database as it is then, so the result, not the preview, is what happened. Writes
   the audit row `roll.import` with the hash and the counts.

| Status | Code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | `path` is not an upload of this election, or `content_hash` is missing |
| 404 | `ELECTION_NOT_FOUND`, `IMPORT_NOT_FOUND` | No such election; no such upload (never sent, or already imported) |
| 409 | `VOTING_ENDED` | Voting has ended |
| 409 | `IMPORT_CHANGED` | The object is not the one that was previewed |
| 409 | `IMPORT_CONFLICT` | Another account took an identifier or email during the commit |
| 503 | `IMPORT_BUSY` | Another import, a close, or another election writing the same people held them longer than the query timeout; nothing was imported |
| 413 | `IMPORT_TOO_LARGE` | Over 10 MB (normally refused by the bucket already) |
| 422 | `IMPORT_ENCODING`, `IMPORT_EMPTY`, `IMPORT_HEADER`, `IMPORT_CSV`, `IMPORT_TOO_MANY_ROWS` | The file cannot be used as a whole |

**The upload is deleted** by every commit, successful or not, and by a preview that refuses the file. It stays after a
successful preview, waiting for the commit, and after a preview that failed with a 5xx. What an admin abandons there, or
what could not be deleted, is removed by the daily job (`src/server/cron.ts`) once it is 24 hours old.
