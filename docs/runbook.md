# Election runbook

For the committee's technical person. Written for one election with under 200 voters, voting on their own phones with
mobile data, a few stations, and codes handed out by hand. One or two technical people can run it.

Screen names and buttons are written as the app shows them, in Indonesian. Times are WIB.

Places to fill in are marked like this:

- `[[NAME: ...]]` a responsible person.
- `[[MEASURED: ...]]` a figure from the rehearsal (plan step 36).
- `[[LIMIT: ...]]` a final sign-in limit.

## Who is responsible

| Job | Person | Phone |
|---|---|---|
| Committee chair: decides to open, extend and close | `[[NAME: chair]]` | `[[NAME: phone]]` |
| Technical person: release, reset, backup, faults | `[[NAME: technical person]]` | `[[NAME: phone]]` |
| Second admin, stands in for the technical person | `[[NAME: second admin]]` | `[[NAME: phone]]` |
| Admin on call on voting day: codes and unlocks | `[[NAME: admin on call]]` | `[[NAME: phone]]` |
| Station operators | `[[NAME: one per station]]` | |

## Addresses

| What | Where |
|---|---|
| The app | `[[NAME: production address]]` |
| Admin and operator sign-in | `/admin/login` |
| Voter sign-in | `/login` |
| First password, or forgotten password | `/reset-password` |
| Results | `/hasil` |
| Database and files | Supabase dashboard, account `[[NAME: owner]]` |
| Hosting and logs | Vercel dashboard, project `pemira-next`, account `[[NAME: owner]]` |

## Your computer

Every command below runs in the `pemira-next` folder, in your own terminal.

- You need Node 24, pnpm, Docker (running) and the Vercel CLI, signed in.
- You need `.env.local` with the project's values. How it is made: [supabase-setup.md](supabase-setup.md). Keep it
  private. Keep a safe copy.
- Never run `vercel link` or `vercel env pull` in this folder. They can overwrite `.env.local`.
- The first `db:drift:remote` or backup downloads a Postgres image. Do this at home, not on voting day.

## Backup

A backup is one encrypted file. It holds the database (accounts, roll, votes, settings) and the files of the app's four
storage buckets. It never touches the bucket `pemira`.

### Once: make the key

```sh
mkdir -p ~/pemira-keys ~/pemira-backups
pnpm db:backup:key --out ~/pemira-keys/backup-key.txt
```

This writes two files.

- `backup-key.txt` is the private key. It opens every backup. Store two copies, apart from the backups, for example one
  in the chair's password manager. **If it is lost, the backups cannot be read.**
  After you have checked a backup, remove this file from the computer that keeps the backups, or a stolen laptop gives
  away both. Bring it back only to restore.
- `backup-key.txt.pub` is the public key. It can only make backups. It is not secret.

### Make a backup

```sh
pnpm db:backup:remote --out ~/pemira-backups/<new-name> --recipient-file ~/pemira-keys/backup-key.txt.pub
```

`<new-name>` is a folder that does not exist yet, for example `2027-before-voting`. The command only reads. It writes
`pemira-backup-<date>.tar.age` into that folder.

It prints the file's `sha256`. **Write it down**, somewhere apart from the file.

It refuses while an election has votes that are not sealed. Such a backup keeps the order in which the votes arrived,
next to each voter's voting time, so it could show who voted for whom. Only to save data when the database is failing,
add `--include-unsealed-ballot-order`, and delete every copy once a backup made after the seal is checked.

If it ends with `WARNING: ... INCOMPLETE`, some signature, candidate or logo files that the database names are not in
storage. The file is written, but the command reports failure (exit code 1). If the app was in use during the backup,
a file replaced or deleted in that time is listed too: run it again. Otherwise those files are gone from storage.

### Check it, every time

```sh
sha256sum ~/pemira-backups/<new-name>/<file>.tar.age
pnpm db:restore:local --archive ~/pemira-backups/<new-name>/<file>.tar.age --identity ~/pemira-keys/backup-key.txt
```

First compare the `sha256` with the one you wrote down. Do this before every restore: the encryption does not prove who
made a file, and anyone with your public key can make one.

The restore goes into a throwaway database on your computer, compares everything, and deletes it again. The last line
must start with `[db:restore:local] VERIFIED`. Any line with `PROBLEM` means the backup is not good enough. It never
writes to Supabase.

Then copy the `.tar.age` file to a second place that is not this computer.

To read the data later, add `--out <new folder>` to keep the files (signatures, photos, logos), and `--keep-db` to keep
the database so you can query it. **Both leave unencrypted personal data on your computer.** Delete the folder when done.
Remove the container with the `docker rm -f` command that the tool prints.

Ctrl-C stops either command and removes what it made. A power cut or a forced kill does not. Then check `docker ps -a`
for `pemira-next-dump-` or `pemira-next-restore-` containers and remove them, and delete a `.partial` backup file or an
`--out` folder that was left.

A backup of 200 voters took 3.5 minutes and was 0.9 MB, plus the candidates' photos. Checking it took a few seconds.

### After the first real backup

Check these once, the first time you back up the real project.

- [ ] The backup says `target: Supabase project xxxx...`. Those four characters are the start of your project's reference
      (it is in the dashboard's address). It also says `server: PostgreSQL 17`.
- [ ] The backup ends with exit code 0 (`echo $?` right after it), and so does the restore, with `VERIFIED`.
- [ ] The four object counts equal the dashboard's. In the SQL Editor (an empty bucket has no row):
      ```sql
      select bucket_id, count(*) from storage.objects
       where bucket_id in ('pemira-media', 'pemira-branding', 'pemira-signatures', 'pemira-imports')
       group by 1 order by 1;
      ```
- [ ] `docker ps -a` shows no `pemira-next-dump-` and no `pemira-next-restore-` container.

## Release

A release puts new code online. Do not release while voting is open, unless voting is broken without it. In that
emergency **there is no backup first**: the backup refuses while votes are unsealed. Skip step 2.

**Before the very first release for voters (plan step 35, not done yet):**

- [ ] Vercel Authentication is on for all deployments today. Voters cannot get past it. Open production.
- [ ] Set `CRON_SECRET` in Vercel (production) and add the daily job to `vercel.json`. Without the daily job, nothing
      keeps Supabase awake.
- [ ] Add the Vercel Firewall rate-limit rule on the sign-in paths. It counts per network address, and phone carriers
      share addresses. Limit: `[[LIMIT: firewall rule]]`.
- [ ] Check that `APP_ORIGINS` is the production address. Variables: [vercel-setup.md](vercel-setup.md).

**Each release:**

1. Test:
   ```sh
   pnpm install
   pnpm typecheck && pnpm lint && pnpm test && pnpm test:integration:docker
   ```
2. If the database holds anything you want to keep, make a backup and check it. Not while an election has unsealed votes
   (during voting, or after it and before the seal): release without a backup.
3. Look at what the database would change. This only reads:
   ```sh
   pnpm db:migrate:remote
   ```
4. If something is pending, apply it, then compare:
   ```sh
   pnpm db:migrate:remote --apply
   pnpm db:drift:remote
   ```
   Stop if `db:drift:remote` reports a difference.
5. Build and search the browser files for secrets. Exit code 0 is the only good one:
   ```sh
   pnpm build && pnpm check:secrets --client
   ```
6. Make a preview: `vercel deploy`. **A preview uses the same database as production.** Do not try things out in it
   once the real roll is loaded.
7. In the Vercel dashboard, open Deployments, then the preview's menu, then **Promote to Production**. Vercel builds it
   again with the production variables.
8. Check: `/health` answers. `/api/v1/elections/current` shows election data (this also proves the database answers;
   before the first election exists it shows an error). In a private window, `/login` opens with no Vercel sign-in.
   You can sign in at `/admin/login`.

A variable changed in Vercel reaches the app only after a new deployment.

**To go back:** Vercel's Instant Rollback returns to the previous production deployment only. It does not undo a
database change.

## Before an election

Do this in order. Start at least two weeks before voting.

### 1. Wake the project, back up the old data

See "Waking a paused project". Then, if the database holds anything from before, make a backup and check it. If it refuses
because an old election with votes was never sealed, seal that one first (see "After the election").

### 2. Remove the test administrator

```sh
pnpm db:seed-admin:remote --remove            # only reads: shows what it would remove
pnpm db:seed-admin:remote --remove --apply
```

Read the list it prints. Accounts that `preview-admin` created stay. Remove those in `/admin/users`.

### 3. Reset the database

**This destroys every account, voter, election and vote.** There is no undo.

```sh
pnpm db:reset:remote
```

It lists what it will drop, then asks you to type `reset the remote database`. If there are votes or voting is open, it
refuses. `--destroy-votes` overrides that and asks for a longer phrase. Use it only after a checked backup.

Then check:

```sh
pnpm db:drift:remote
pnpm access:check:remote
```

The reset leaves storage files. In the Supabase dashboard, under Storage, delete old files from `pemira-media`,
`pemira-branding`, `pemira-signatures` and `pemira-imports`. Keep the buckets. **Do not touch the bucket `pemira`.**

### 4. Make the real admin accounts

After a reset there is no account at all. The temporary `preview-admin` is the only way in.

1. ```sh
   pnpm db:seed-admin:remote --apply --password-file ~/pemira-keys/temp-admin.txt
   ```
2. Sign in at `/admin/login` as `preview-admin`, with the password from that file.
3. Open `/admin/users`. Press **+ Tambah Pengguna**. Make an account with role **Admin** for the technical person and
   one for the second admin.
4. Sign out. Sign in as yourself.
5. Remove the temporary account, then its password file:
   ```sh
   pnpm db:seed-admin:remote --remove --apply
   rm ~/pemira-keys/temp-admin.txt
   ```

Do step 5 before you create the election. With two admins, one can use **Reset PW** for the other.

### 5. Set up the election

All under `/admin/pengaturan` ("Pengaturan Pemilu") unless said otherwise.

- **Buat Pemilu Baru**: fill in name, slug and year, then **Buat & Aktifkan**. After a reset it gets number 1. The
  Vercel variable `NEXT_PUBLIC_ELECTION_ID` must hold that number.
- Tab **Tahapan & Jadwal**: set the start and end of **all six** phases, Pendaftaran to Rekapitulasi, in order and without
  overlap. It is refused otherwise. Press **Simpan Jadwal**. Times are on the clock of the computer you type on, so set it
  to WIB.
- Tab **Mode Pemilihan**: online, TPS or both. Press **Simpan Pengaturan Mode**. It cannot change once voting runs.
- `/admin/kandidat`: **+ Tambah Kandidat**, and go through the steps with **Simpan & Lanjut**. On the last one tick
  "Data sudah dicek dan disetujui panitia.", press **Publish Kandidat** and confirm **Publikasikan**.
- `/admin/tps`: **+ Tambah TPS** for each station. On the station's page: **Generate QR**, then
  **Download/Print QR (PDF)**. Under "Tim Operator", **Tambah Operator**.

**Once the Voting start time passes, voting IS open.** Nobody has to press anything. From then on the voting mode is
fixed, and candidates, stations and voters cannot be deleted. So:

- [ ] Candidates and the voter list are finished before the start.
- [ ] A second person has checked the **saved** start date and time of Voting (reload the page first), including month and
      year.

### 6. Import the voter roll

Format: [import-format.md](import-format.md). CSV, UTF-8, with NIM as text.

1. `/admin/dpt`, then **+ Import DPT**. **Unduh Template CSV** gives the columns.
2. **Unggah dan Periksa**, read the "Pratinjau", then **Impor Sekarang** and **Ya, Impor**.
3. Read every refused row and warning. Fix the file and import again. An import never removes anyone.
4. Compare the number of voters with the committee's list.

After a reset the faculty list is empty, so the import warns about unknown faculties. Voters are imported anyway.

### 7. Issue and hand out codes

A code is how a voter sets their first password. **A code is valid for 7 days** and is shown only once. So issue codes
no more than 7 days before voting ends.

1. `/admin/dpt`, section **Kode Aktivasi**. With no filter set there, it covers the whole roll.
2. **Terbitkan Kode**, then **Terbitkan**.
3. **Cetak Kartu** (or **Unduh CSV**, and open the NIM column as text). Do this before you leave the page.
4. **Tutup Batch**.
5. Hand each card to its voter, after checking who they are. Delete the CSV file and spare cards afterwards: they are
   live passwords.

Ask voters to activate **before voting day**: open the card's link or `/reset-password`, enter NIM and code, choose a
password, press **Simpan Password**. This avoids a rush on the day.

Who has not activated: on the DPT list, filter **Aktivasi**, "Kode diterbitkan" or "Belum ada kode".

One voter lost a card: open the voter (**Detail**), card **Kode Akun**, **Terbitkan Kode Baru**. The old code stops
working.

### 8. Back up and check

Make a backup and check it. This is the copy of the roll and the setup.

### 9. Quota and pause check

Do this a week before, and again on the morning.

| Where | Look at | Free limit | Expected for one election |
|---|---|---|---|
| Supabase dashboard | project is not paused | pauses after 7 quiet days | |
| Supabase, Usage | database size | 500 MB | 16 MB |
| Supabase, Usage | storage | 1 GB | under 15 MB |
| Supabase, Usage | egress per month | 5 GB | about 0.1 GB, and up to 1.8 GB more if the photos are 3 MB each: keep them under 300 kB |
| Vercel, Usage | function invocations per month | 1,000,000 | about 30,000 |
| Vercel, Usage | active CPU per month | 4 hours | about 10 minutes |
| Vercel, Usage | edge requests per month | 1,000,000 | about 65,000 |
| Vercel, Usage | data transfer per month | 100 GB | about 0.5 GB |

## On the day

### Before opening

- [ ] Both admins can sign in.
- [ ] `/api/v1/elections/current` shows the election.
- [ ] `/login` opens on a phone with mobile data.
- [ ] Each operator signs in at `/admin/login` and lands on `/tps-panel`. Each station's QR is printed.
- [ ] One spare phone at the committee desk, for a voter without a working phone.
- [ ] The admin on call has a laptop, the admin sign-in, and the Supabase sign-in.

### Opening

Voting opens by itself at the scheduled start, also for a new election. There is no timer: the first visit, vote or
check-in at or after the start opens it.

At the start time, open or reload `/admin/pengaturan`. **Kontrol Voting** shows `VOTING_OPEN`.

**Buka Voting Sekarang** is only a backup. It works only inside the Voting window, and is refused when the Voting start or
end is missing or not saved ("Jadwal Voting belum disimpan. ..."). If voting is open already it says "Voting sudah terbuka
sesuai jadwal.".

### Postponing

The committee chair decides.

- **Before the start:** move the schedule in **Tahapan & Jadwal** and press **Simpan Jadwal**. Do it this way if you can.
  Move the later phases too, so that nothing overlaps.
- **Voting has opened and nobody has voted yet:** save a schedule with a later Voting start. The election goes back to not
  open. Reload and check that **Kontrol Voting** shows `BELUM DIBUKA`.
- **Somebody has voted:** saving a later start (and end) only **pauses** voting until the new start. Votes already given
  stay. **Kontrol Voting** still shows `VOTING_OPEN`, but no vote is accepted before the new start. This also works for an
  election that ended by its schedule, as long as it is not sealed (up to one hour after the end).

**Never press "Tutup Voting Sekarang" to postpone.** It seals the election for good.

An election whose voting time passed without a single vote is not sealed by itself. It waits until an admin moves the
schedule, or presses **Segel Suara Sekarang** (which cannot be undone).

### What to watch

- `/admin/monitoring`: how many have voted. **Refresh Sekarang** updates it. Numbers per candidate stay hidden until the
  votes are sealed.
- Stations: the queue on each panel.
- Vercel dashboard, Logs: errors. **Logs are kept for one hour only.** Copy anything that matters at once.
- Server errors on voting, check-in and import are also kept in the database. In Supabase, SQL Editor:
  ```sql
  select created_at, action, request_id, metadata from public.admin_audit_log
   where action like '%.server_error' order by created_at desc limit 20;
  ```

During voting: no release (except a broken one, see "Release"), no reset, **no backup**, no `db:seed-admin:remote`.

### Who decides what

| Question | Who decides |
|---|---|
| Who may vote; a disputed identity | committee chair |
| Extend voting, or close early | committee chair; the technical person carries it out |
| A new code, or an unlock | admin on call, after checking identity |
| Approve or refuse a check-in | station operator |
| Release a fix, or wait | technical person, with the chair |

### Station visits

The voter opens `/voting-tps`, then scans the station QR or shows their own QR. Without a camera the operator uses
**Input NIM**. The operator presses **Setujui** or **Tolak**. After approval the voter has 15 minutes to vote. A check-in
that nobody answers lasts 10 minutes.

A voter with no smartphone uses the committee phone: they sign in themselves, vote, and press **Keluar**.

### Codes on the day

Station operators cannot issue codes. They call the admin on call. Full procedure:
[tps-flow.md](tps-flow.md), section 7.

1. Check the person's identity.
2. `/admin/dpt`, find the NIM, **Detail**, card **Kode Akun**, **Terbitkan Kode** (or **Terbitkan Kode Baru**).
3. Hand it to the voter, or **Salin Tautan** and send it to that voter only.
4. The voter uses it at `/reset-password`, then signs in.

An activation code (never signed in before) lasts 7 days. A reset code lasts **15 minutes**: issue it when the voter is
ready.

### When a voter cannot sign in

Read the message on the voter's screen.

| The voter sees | It means | Do this |
|---|---|---|
| "NIM/NIDN/NIP atau password salah." | wrong password, or never activated | give a code |
| "Kode salah, sudah dipakai, atau sudah kedaluwarsa. ..." | the code is old, used or mistyped | issue a new code |
| "Terlalu banyak percobaan. Coba lagi nanti." | too many tries from one network address | see below |
| "Layanan masuk sedang sibuk. ..." | the whole system is at its limit per minute | wait one minute |
| "Terlalu banyak percobaan untuk akun ini. Hubungi panitia untuk membuka kunci." | too many tries on this NIM today | unlock, see below |
| "Terlalu banyak kiriman. Status suara belum pasti; ..." | the vote was sent too often | wait a moment, send again |

**"Terlalu banyak percobaan" can hit an innocent voter.** Phone carriers put many phones behind one shared address. Then
strangers count towards the same limit. The message does not say which limit it was. The admin on call does this:

1. Ask the voter to stop. Every press counts, also a successful one.
2. Wait one full minute. Try once.
3. Still refused? Change the network: the committee's Wi-Fi, or the committee phone on Wi-Fi.
4. No other network? Wait until the next quarter hour (:00, :15, :30, :45) and try once.
5. Many voters refused at once? Spread them: a few at a time. Tell the technical person.

There is no button that clears this.

**Unlock an account.** There is no unlock screen in the app. The lock ends by itself at 07:00 WIB the next morning. To
end it now: Supabase dashboard, SQL Editor. Put the NIM in **small letters** in both places:

```sql
delete from public.auth_throttle
 where (bucket like '%.identifier' and key = '<nim>')
    or (bucket like '%.pair' and starts_with(key, '<nim>|'));
```

Run exactly this and nothing wider. It is not recorded by the app, so write down the time, the NIM, who asked and why.
If the voter did not make those attempts, someone may be guessing: tell the chair.

### Sign-in limits

| Limit | Vercel variable | Default | Final |
|---|---|---|---|
| Tries for one NIM from one address, per 15 minutes | `AUTH_PAIR_LIMIT` | 5 | `[[LIMIT: per NIM and address]]` |
| Tries for one NIM, per day | `AUTH_IDENTIFIER_LIMIT` | 30 | `[[LIMIT: per NIM]]` |
| Tries from one address, per minute | `AUTH_IP_LIMIT_PER_MINUTE` | 20 | `[[LIMIT: per address]]` |
| Password checks for everyone, per minute | `AUTH_HASH_CAP_PER_MINUTE` | 30 | `[[LIMIT: whole system]]` |

The limit per address must stay below the limit for everyone, or the app does not start. A change needs a new
deployment, so decide before the day. Background: [auth-hashing.md](auth-hashing.md).

At the rehearsal, with the default limits, 40 of 200 voters who came at once got in during the first minute. Details:
[rehearsal-2026-12-22.md](rehearsal-2026-12-22.md).

### Extending voting after an outage

The chair decides. Act before the votes are sealed: **once somebody has voted, the seal happens by itself one hour after
the end.** A sealed election can never be opened again.

1. `/admin/pengaturan`, tab **Tahapan & Jadwal**. Set the end of Voting to the new, later time. **Simpan Jadwal**.
2. Reload. **Kontrol Voting** must show `VOTING_OPEN`: a later end opens voting again by itself. If it does not (voting
   had been closed by hand and the seal failed), press **Buka Voting Sekarang**.
3. At the stations, check in again anyone who was approved but has not voted. Their old approval keeps its old time.
4. Tell the voters the new end. Write down when and why.

### Closing

Voting ends at the scheduled time. To end it early, press **Tutup Voting Sekarang** and confirm **Tutup Voting**. That
also seals the votes and publishes the results. It cannot be undone.

If it says "Gagal menutup voting.", try once more. If it fails again, follow
[closing-voting.md](closing-voting.md), "When closing hangs".

## After the election

1. **Close**, as above.
2. **Seal.** If the page shows "Hasil sedang difinalkan", press **Segel Suara Sekarang** and confirm **Segel Suara**.
   Wait for "Suara berhasil disegel.". If it shows "Perlu tindakan: masalah pada penyegelan hasil", stop. Keep the
   message and call whoever maintains the system.
3. **Results.** Check `/hasil`. Keep a printout or screenshot, signed by the committee.
4. **Exports.**
   - Roll with who voted: `/admin/dpt`, **Export Data**.
   - Signature sheets have no button. While signed in as admin, open this address in the browser, with the election's
     and the station's numbers:
     `/api/v1/admin/elections/<election>/voters/signatures/export?tps_id=<station>`.
     Over 200 signatures, add `&part=1`, `&part=2`.
   - That sheet lists only voters tied to a station. After a reset there is no faculty list, so sheets by faculty
     (`?faculty_code=`) are empty. Who signed is in the roll export, column "Tanda Tangan". The signature pictures are
     in the backup.
   - These files hold personal data. Give them only to people who need them.
5. **Backup, with files.** Make a backup and check it. Keep two copies in two places. Do this before the project goes
   quiet and pauses.
6. **Old accounts.** In `/admin/users`, remove the operator accounts.
7. **Optional: `VACUUM FULL`.** Sealing shuffles the votes, but traces of the old order can stay on disk until this
   rewrites the tables. Only after the backup, and only when nobody is using the app. Connect with the dashboard's
   **session** pooler details (port 5432). It asks for the database password. Give the certificate's full path, starting
   with `/`: otherwise Docker takes it for a volume name.
   ```sh
   docker run --rm -it -v /full/path/to/prod-ca.crt:/ca.crt:ro postgres:17 \
     psql "host=<session pooler host> port=5432 dbname=postgres user=postgres.<project ref> sslmode=verify-full sslrootcert=/ca.crt"
   ```
   ```sql
   VACUUM (FULL, ANALYZE) public.votes, public.voter_status;
   ```
8. Optional: **Arsipkan Pemilu** in `/admin/pengaturan`. It cannot be undone.

A backup taken while voting is open, or before sealing, shows the order in which votes arrived. The command refuses it.
If you made one with `--include-unsealed-ballot-order`, delete every copy after the sealed backup is checked.

## Waking a paused project

Supabase pauses a free project after 7 days with very little use. The app then cannot reach its database.

1. Open the Supabase dashboard and the project.
2. Press **Resume project** and confirm. Data and files are still there.
3. Wait until the dashboard shows the project as active.
4. Check: `pnpm db:drift:remote`, then `/api/v1/elections/current`, then sign in at `/admin/login`.

Supabase allows this for a limited time after the pause (one year on 2026-12-22; the dashboard shows the date). Do not
rely on it: keep your own backup.

## What cannot be recovered

- **Anything after the last backup.** The free plan makes no backups for you.
- **Loading a backup back into Supabase has no tool.** A backup restores to your own computer, to check and read it.
  Putting it back online needs a developer.
- **A lost private key.** The backups can never be read.
- **A reset database.** Accounts, roll, elections and votes are gone.
- **A cast vote** cannot be changed or taken back.
- **A sealed election** cannot be reopened, and its times cannot change.
- **A code that was not saved.** Issue a new one.
- **A forgotten password.** Nobody can read it. Issue a reset code.
- **Vercel logs** older than one hour.
- **The secrets `JWT_SECRET` and `ACCOUNT_CODE_PEPPER`.** Vercel will not show them again. Keep `.env.local` safe. A new
  pepper makes codes already handed out stop working; a new `JWT_SECRET` signs everyone out.
