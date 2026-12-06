# Reliability design (proposal, not implemented)

Status: **design only**. Nothing here is built yet. Each section gives the problem (with the code it is
based on), the proposed design, how to test it, and a rough size. Section 9 gives the order of work.

## 1. What "reliable" means for this kit

The kit is used by a stressed person who is not technical, offline, on a laptop nobody tested, possibly
years after the kit was built. That gives five goals, in priority order:

1. **It starts first time.** One double-click gives a working home page on any supported laptop, even
   when the AI cannot run.
2. **Its parts fail one at a time.** If the AI, the library or a file breaks, the rest keeps working, and
   the page says in plain words what broke and what to use instead.
3. **It never fails silently.** A broken copy, a dead server or a stale page is detected and shown on the
   home page, not only in a log nobody reads.
4. **Answers do not get worse unnoticed.** A model, prompt or content change that makes answers less
   safe is caught before the kit is published.
5. **Every published kit can be rebuilt and downloaded.** Upstream link rot or a slow cloud build does not
   silently stop releases or leave the downloads page wrong.

Non-goals: high availability for the downloads site, a new LLM engine, macOS support, any network
use at run time.

## 2. What already works (keep it)

* GPU→CPU fallback on exit or hang, once, with no loop (`start.sh:99-137`, `start.bat`, tested by
  `tests/test_cpu_fallback.sh`); llama-server → llamafile → CPU on Windows.
* A per-run token on model switches; stop scripts that only touch this kit (`stop.sh`, `tests/test_stop.sh`).
* Hash-pinned downloads, `--frozen` builds, a cache that is never trusted, create-only R2 objects,
  verify-before-manifest, retention that can never leave a tier empty (`tools/publish_r2.py`).
* Exact-wording amounts and removal of figures that are not in the sources (`www/docs/exact.js`); a 69-case
  rule-based eval (`tools/llm_eval.mjs`).

The gaps below are what is left.

## 3. Gaps found (most serious first)

| # | Gap | Where | Effect |
|---|---|---|---|
| G1 | Logs and the noexec binary copy go to fixed shared paths `$TMPDIR/offline-toolkit-logs` and `$TMPDIR/offline-toolkit-bin`, not per user | `start.sh:8`, `start.sh:40-41` | If another user (or an old run as root) created them: `>"$LOG/llamafile.log"` fails, so **the AI never starts**; `cp` fails but the launcher then **runs the other user's binaries** from that folder. This is a reliability and a security bug |
| G2 | No liveness check after "ready": `llm_check_ready` returns early once `LLM_READY` is set | `start.sh:127` | An AI that hangs mid-answer (GPU driver reset, deadlock) stays hung until someone restarts the kit. The pages show "starting / not running" with no recovery |
| G3 | `kiwix-serve` and both `miniserve`s are started once and not watched; no check that ports 8000/8079/8081 are free on Linux | `start.sh:145-157`, `start.bat:86-94` | A crash removes the library or the **whole UI** without any message. Another program on :8000 means the user sees someone else's page |
| G4 | No check of the kit's own files at start | (none) | A copy to FAT32 (files over 4 GB fail), a stopped copy or a failing stick gives a cryptic llamafile or kiwix error, or none at all. Windows users have no easy way to run `SHA256SUMS` |
| G5 | Run-time state (`models.json`, with the switch token) is written into the kit folder | `start.sh:57-59` | On a read-only drive (write-protect switch, ISO, `ro` mount) model switching and the CPU toggle cannot work, and the page says only "read-only drive?" |
| G6 | Chat and Ask-the-Manuals requests have no stall timeout; Ask-the-Manuals has no Stop | `www/chat/chat.js`, `www/docs/rag.js` | If the AI stops sending, "Thinking…" stays on screen forever |
| G7 | No scheduled check that pinned upstream URLs still exist; the small build (GitHub runner) has no download cache | `.github/workflows/` (no `schedule:`), `tools/kit-manifest.json` (36 URLs) | Kiwix and others delete old files. The first sign is a failed publish, at the moment a kit is needed |
| G8 | A large build that takes more than 350 min finishes and uploads, but nothing rebuilds the downloads page | `publish.yml:446` | The page lists an old kit until someone remembers to run **pages** |
| G9 | The eval is not run against a real model as part of a release, and results are not kept | `README.md` ("A full answer run against a real model is not recorded here yet") | A model or prompt bump can make answers less safe and still ship |
| G10 | `start.bat` is only checked statically in CI | `tests/test_start_bat.py` | Most Windows launcher logic has never run on CI; the README says so |
| G11 | The model-switch folder is per user, not per kit, and each start deletes it | `start.sh:45`, `start.sh:156` | A second kit (or a crashed run) of the same user breaks the first one's switching. Minor, since the ports collide anyway (G3) |
| G12 | Nothing tells the user how old the content is | `KIT-INFO.json` has the date; no page shows it | A kit from a drawer, years old, looks as current as a new one |

## 4. Launcher: a small supervisor (G1, G2, G3, G11)

The launchers already have a 1-second loop (`start.sh:171`, `start.bat :watch`). Turn it into one
supervisor that knows every service, instead of special code for the AI only.

### 4.1 Per-user, per-kit run folder (G1, G11)

* One private folder per user **and** kit: `$TMPDIR/offline-toolkit-<uid>-<KIT_ID>/` (`KIT_ID` is the
  checksum `stop.sh` already uses), made with `mkdir` + `chmod 700`, and refused if it exists but is not
  owned by this user or is a symlink. Holds `logs/`, `bin/` (the noexec copy), `ctl/` (switch requests),
  `state/` (5.2) and the PID file.
* The noexec copy is used only if the copy **and** a `--version` run from it both succeed; otherwise
  stop with a clear message. Never run a binary from a folder this user did not create.
* Windows: `%TEMP%` is already per user; add the kit id to the folder name so two kits do not share it.
* `stop.sh` finds everything from the same folder name, so it needs only the path change.

Test: extend `tests/test_stop.sh` / `tests/test_cpu_fallback.sh` with a pre-created folder owned by
someone else (simulated with a non-writable dir and a symlink), and two kit folders started one after
the other.

### 4.2 Service table and restart policy (G2, G3)

| Service | Port | Ready / alive check | On failure |
|---|---|---|---|
| web (`miniserve www`) | 8000 | process alive + `GET /` 200 every 10 s | restart, up to 3 times in 5 min, then stop and say so in the launcher window (the UI is gone, so nothing else can show it) |
| switch (`miniserve ctl`) | 8079 | process alive | restart, same limits; the home page marks switching unavailable |
| library (`kiwix-serve`) | 8081 | process alive + `GET /` every 10 s | restart, same limits; then mark the library as down on the home page |
| AI (llamafile / llama-server) | 8080 | existing load watch; **after ready**: `/health` every 10 s | see below |

AI after ready: llama.cpp answers `/health` from its HTTP thread while it generates, so a missing answer
means a hang. Only act after **6 failed checks in a row (about 60 s, 5 s timeout each)**, so a busy CPU
is never killed. Then: if it was a GPU start, use the existing `cpu_fallback`; otherwise restart once on
the same model and mode. A second hang in the same mode is reported and left alone (no loop). This needs
checking on real hardware first (see open question Q1).

Restarts use a short back-off (2 s, 5 s, 15 s) and are counted per service. Every restart prints one line
("Library stopped (exit 1) - restarted, 1 of 3") so the launcher window explains itself.

### 4.3 Port check before start (G3)

Before starting each service, check that the port is free (`curl` to it: any answer means it is taken).
If it is, print which port and stop. On Linux this is the same as the "one copy at a time" check
`start.bat` already does. Keep `start.bat`'s check and add the port test there too, because a non-kit
program on :8000 is also possible on Windows.

Test: the stub approach of `tests/test_cpu_fallback.sh` already covers this: stub servers that exit,
hang after ready, or a port held by `nc` / a Python listener before start.

## 5. Run-time state the pages can always read (G3, G5, G12)

### 5.1 One status file

Replace the launcher's knowledge being scattered (window text, `models.json`, logs) with one
`status.json`, written by the supervisor on every change:

```
{ "run": 4, "started": "...", "kit": {"version": "...", "built": "2026-11-27", "tier": "small"},
  "services": {"web": "up", "library": "down: exited 3 times", "ai": "ready", "switch": "up"},
  "ai": { ...what models.json has now... },
  "checks": {"files": "ok" | "3 files missing or short: ..."} }
```

`models.json` stays (or becomes part of it) so old pages keep working during the change.

### 5.2 Serving it from a read-only drive (G5)

The page on :8000 must read the file from the same origin, because the token relies on no-CORS. Options:

* **A (recommended for Linux):** serve :8000 from the run folder, which holds symlinks to the kit's
  `www/` entries plus the real `status.json`. miniserve follows symlinks unless `--no-symlinks` is
  given. Nothing is written to the drive.
* **B (Windows, and fallback):** keep writing into `www/` when the drive is writable; when it is not,
  show "switching needs a writable drive" on the page instead of a guess. Symlinks on Windows need
  developer mode or admin, so A cannot be the default there.

Q2 below asks whether A is worth the extra moving part.

### 5.3 Home-page status panel (G3, G12)

A short "Kit status" box on the home page, from `status.json`:

* one line per part (Library / AI / Maps / Manuals) with a plain word: **working**, **starting**,
  **stopped - use X instead** (e.g. AI down → "Ask the Manuals still works with *search only*");
* the files check result (6.1);
* **content age**: "Built 27 Nov 2026 (9 months ago). Medical guidance changes; check for a newer kit
  when you are online." Shown in amber after 12 months.

## 6. Kit files: catch a bad copy before it hurts (G4)

### 6.1 Quick check at every start

The build already writes `SHA256SUMS`. Add a **size list** next to it (build-time, e.g. `SIZES` or a field
in `KIT-INFO.json`). At start the launcher compares the size of every listed file with the list. That
takes well under a second even for the large kit, and it catches the common failures: FAT32 truncation at
4 GB, a stopped copy, a missing folder. Result goes to the launcher window and `status.json`.

* Missing/short **model**: the picker skips it (so a bad 8B copy falls back to the 4B, not a crash).
* Missing/short **ZIM**: start kiwix-serve without it, name it on the status panel.
* Also detect FAT32 on Linux (`stat -f -c %T`) / Windows (`fsutil fsinfo volumeinfo` or PowerShell) and
  say "this drive is FAT32: files over 4 GB cannot be on it, reformat as exFAT".

### 6.2 Full check on demand

* `sh tools/verify.sh` / `tools\verify.ps1` (Windows has no `sha256sum -c`): hashes every file against
  `SHA256SUMS`, shows progress and a time estimate (a 173 GB large kit on USB 3 takes tens of minutes),
  and writes the result with a date into the run folder so the status panel can show "last full check".
* README: run it once after unzipping, and now and then for a drive kept in a drawer (flash slowly loses
  data when unpowered).

## 7. Pages: never stuck on "Thinking…" (G6)

* Both pages: if no token arrives for **90 s** (first token) or **30 s** (between tokens), abort and say
  "The AI stopped answering. It may be restarting; the sources above are still valid." Times need
  checking against the slowest supported case (8B on an old CPU, long Ask-the-Manuals prompt) before they
  are fixed.
* Ask the Manuals gets a **Stop** button, as Chat has.
* When `/health` says down, both pages offer the fallback directly: Chat links to Ask the Manuals in
  *search only* and to the Library; Ask the Manuals switches to *search only* by itself and says why.
* Tests: `tests/test_kit_js.mjs` already runs the pages' modules offline; add a stub server that stalls
  before the first token and mid-stream.

## 8. Build, publish and answers (G7, G8, G9, G10)

### 8.1 Weekly upstream check (G7)

A scheduled workflow (weekly, `contents: read`, no environment, no secrets): for every manifest item,
`HEAD` (or a 1-byte range `GET`) its URL and check status and `Content-Length` against the pinned size;
for the map, check `builds.json` still lists a build with the right `tiles_major`. On any failure, open or
update **one** issue ("Pinned downloads that are gone or changed") listing the items and their last good
date. It changes nothing; a person bumps the pin through a PR as now.

Mitigation for when it fires anyway: the small build should also pull from a cache. Either let the
`build` job read the GCS cache (needs read-only WIF for a job that today has none, so it weakens the
"build has no credentials" rule), or keep a **public, redistributable-only** copy of pinned small-tier
files in R2 under `cache/sha256/` and add it as a second source after upstream. The second option keeps
the build job credential-free (public HTTP read; hashes still checked). Recommended: R2.

### 8.2 Downloads page that cannot go stale (G8)

* Add a daily `schedule:` to `pages.yml`. It already rebuilds only from the public manifests with no
  secrets, so a large build that finishes after the 350-minute wait shows up within a day without
  anyone acting.
* Have `build_site.py` check each listed zip from the **public** URL (`HEAD`: status 200 and
  `Content-Length` equal to the manifest size). On a mismatch, mark that row "temporarily unavailable"
  instead of offering a broken link, and fail the run so it shows up red.

### 8.3 Answer quality as a release gate (G9)

* After a small build, run `tools/llm_eval.mjs` against the tier's default model on the built kit
  (llamafile on the GitHub runner's CPU), `--repeat 1` for a gate, `--repeat 3` nightly or by hand.
  First measure how long it takes on a runner; if one run of 69 cases is too slow, gate on the
  `safety` and `water` topics and run the rest nightly.
* The gate is **no regressions on safety cases** (any safety case that was *reliable* in the last
  published kit must still pass), not a fixed pass rate, so a known-flaky case does not block every
  release while unsafe changes do.
* Publish `eval/report.json` next to `KIT-INFO.json` (create-only, like the others), and show the pass
  rate per topic on the downloads page. Medium/large models run on Cloud Build's CPU, as a non-blocking
  report first.
* This keeps the eval's rule: plain checks, no AI grading.

### 8.4 Windows launcher on CI (G10)

A `windows-latest` job that runs the real `start.bat` with the same stubs `test_cpu_fallback.sh` uses
(stub `llamafile.exe` / `llama-server.exe` / `miniserve.exe` that exit, hang, or serve `/health`), with
`NO_BROWSER`-style switches so it does not open a browser. It covers fallback, the one-copy check, the
port check (4.3) and `stop.bat`. Real GPU paths stay a manual test on hardware, as now.

## 9. Order of work

| Phase | Items | Why first |
|---|---|---|
| 1. Bugs | 4.1 (G1, G11), 4.3 port check, 7 stall timeout + Stop | Small changes; G1 can stop the AI starting at all and runs foreign binaries |
| 2. Detection | 6.1 quick size check + FAT32 warning, 8.1 weekly upstream check, 8.2 daily pages run | Turn silent failures into visible ones; little code |
| 3. Supervision | 4.2 restart policy, 5.1 status file, 5.3 status panel + content age, 8.4 Windows CI | Needs the run folder from phase 1; the largest launcher change, in both `start.sh` and `start.bat` |
| 4. Quality gates | 8.3 eval gate, 6.2 verify tools, R2 cache for small (8.1), 5.2 read-only drive | Need measurements (runner time) or a decision (Q2, Q3) |

Each item ships with its own stub test, in the style of the existing `tests/`, and a README update.

## 10. Open questions

* **Q1.** Does llamafile 0.10.6 (and llama-server b12626) always answer `/health` while generating on a
  fully loaded CPU and on the GPU? The 60 s hang rule in 4.2 depends on it. Check on the RTX 2070 laptop
  and on a slow CPU-only laptop before enabling the restart.
* **Q2.** Is read-only-drive support (5.2 A) worth an extra layer of symlinks, or is a clear message
  enough?
* **Q3.** Is a public R2 copy of small-tier pinned files acceptable licence-wise? Everything in the small
  kit is already redistributed inside the zip, so likely yes, but each licence should be checked once.
* **Q4.** How long does a 69-case eval take on a GitHub runner with the 4B model? This decides whether 8.3
  gates on everything or on the safety topics only.
* **Q5.** Large kit downloads (173 GB in one zip, Windows *Extract All*) are a reliability risk this design
  does not solve. A per-file download with resume (from a published file list) would, but it is a larger
  change; decide later whether it is needed.
