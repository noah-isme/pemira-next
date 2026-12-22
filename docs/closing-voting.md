# Closing voting, and what to do when closing hangs

For the admin who ends the vote. The page is `/admin/pengaturan`; the steps of "When closing hangs" are run by
`tests/integration/server/seal-not-delayed.test.ts` ("many voters") against voters who send without a pause.

## The normal ways

| Way | What happens |
|---|---|
| The scheduled end comes | Votes are refused from that instant. The committee can still extend for one hour. The votes are sealed by "Segel Suara Sekarang", or by themselves one hour after the end (at the next read of the results, at the latest by the daily job). An election without a single vote is not sealed by itself. |
| "Tutup Voting Sekarang" (Kontrol Voting), before the end | Voting closes, open check-ins expire and the votes are sealed, in one step. It cannot be undone, and the results become public. |

## When closing hangs

Closing waits until no vote is being recorded at that instant. While very many voters are sending, that instant may not come: the
button shows "Memproses..." and after about 15 seconds the page says "Gagal menutup voting.", and below the button "Terlalu banyak
pemilih sedang mengirim suara, sehingga perintah ini belum dijalankan. Voting masih terbuka." (503 `ELECTION_BUSY`). Nothing was
changed, and one more try is harmless. If that fails too, do not keep trying; end voting through the schedule, which waits for nobody
(the text below the button names the same steps):

1. In `/admin/pengaturan`, open the tab "Tahapan & Jadwal" and set the **end of Voting** to a time that has just passed: one or two
   minutes ago, on the clock of this computer, in its time zone. The form knows minutes only.
2. Press "Simpan Jadwal" and wait for "Jadwal pemilu diperbarui.". From now on no vote is accepted; whoever sends one is told that
   voting has ended. Votes recorded until then count.
3. **Reload the page.** It does not notice by itself that voting has ended.
4. A notice at the top says "Hasil sedang difinalkan". Press "Segel Suara Sekarang" and confirm. "Suara berhasil disegel." is the end:
   voting cannot be opened again and the results are public. If it answers "Terlalu banyak pemilih ..." or not at all, press it again;
   repeating it is harmless.

Until step 4 the end can still be moved to a later time, which opens voting again.

What may look wrong on the way:

- **"Server tidak menjawab. Muat ulang halaman ini untuk memeriksa ..."** below the button: the connection was lost, so voting may
  have been closed after all. Reload first; go on with step 1 only if voting is still open.
- **"Pemilu sudah ditutup. Muat ulang halaman ini, lalu tekan "Segel Suara Sekarang" ..."** when pressing "Tutup Voting" (400
  `ELECTION_ALREADY_CLOSED`): the end has passed, and a page that was not reloaded still offers the button. That is no problem: voting is
  closed, go on with step 3. After the seal the text is "Pemilu sudah disegel ..." (409 `ELECTION_SEALED`).
- **"Akhir voting ini sudah lewat lebih dari satu jam ..."** (409 `VOTING_END_TOO_EARLY`): the end was set more than an hour back, often a
  wrong day or time zone. Nothing was saved; enter a time of the last few minutes.
- **"Periksa kembali jadwal ..."**: the phases overlap in the form. Moving only the end of Voting to an earlier time does not cause that;
  reload and change nothing else.
- **"Perlu tindakan: masalah pada penyegelan hasil"**: the seal ran and refused, because the numbers did not agree. Voting stays closed.
  This is not a matter of waiting: keep the message and call whoever maintains the system.
- **"Segel Suara Sekarang" is missing** and there is no notice: the end has not passed yet for the server. Check the date and the minute.

Without the page, as a signed-in admin (every write also needs the headers `Origin` and `X-Expected-Account`, the id of that account):
`PUT /api/v1/admin/elections/{id}` with `{"voting_end_at": "<ISO time just past>"}`, then
`POST /api/v1/admin/elections/{id}/actions/seal`.

## Why

Every vote holds a shared lock on the election while it is recorded; closing and sealing need that lock alone, and the database
does not let them go before new votes. Moving the end needs no such lock. After the end, votes are refused before they take the lock, so the seal
gets it at once. Measured on a local database with twenty voters at a time:

| Load | Wait of closing |
|---|---|
| 1500 voters, one vote each, about 470 per second | until the rush is over, 2.6 to 2.7 s |
| 20 voters whose votes are refused, as fast as the limit of 30 per voter and minute allows | 1.0 to 1.5 s |
| the same without that limit | more than 10 s; with the steps above, end moved and sealed in 0.3 s |
