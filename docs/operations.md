# Operations

Day-two tasks for a Podium deployment. Everything below uses your `az` and `gh` logins; no secret ever needs to be
copied out of Key Vault by hand.

## Where things live

| What | Where |
|---|---|
| Index (sources, decks, builds, grants, share links, views) | Table storage in the Podium storage account (`stpodium…`) |
| Build artifacts | one blob container per build, `b-<buildId>-<hash>`; retention keeps the served, pinned and rollback builds |
| Secrets | Key Vault `kv-podium-…`: `podium-signing-key`, `github-private-key`, `github-client-id`, `github-client-secret`, `github-webhook-secret` |
| Cookie / antiforgery keys | DataProtection key ring in blob storage, wrapped with the Key Vault key `podium-dataprotection` |
| Logs | Log Analytics: `ContainerAppConsoleLogs_CL` (web + builder output), `ContainerAppSystemLogs_CL` (revisions, probes, restarts) |

The web app reads secrets through Key Vault references; Container Apps re-syncs them roughly every 30 minutes
(`SyncingSecretFromAzureKeyVault…` in the system logs). To apply a rotated secret immediately, restart the active
revision:

```pwsh
az containerapp revision list -g rg-podium -n podium-web --query "[?properties.active].name" -o tsv |
  ForEach-Object { az containerapp revision restart -g rg-podium -n podium-web --revision $_ }
```

## Rotating secrets

Rotate in this order when you suspect a leak; each item is independent otherwise.

### Signing key (`podium-signing-key`)

Signs builder callback tokens, view tokens for the external origin and signed viewer file links.
Rotating it invalidates all of them at once: open deck tabs on the external origin will bounce through the library
once, and **a build in flight will fail to report** (it is retried by the next push or a manual rebuild).

```pwsh
$bytes = [byte[]]::new(32); [System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
az keyvault secret set --vault-name <kv> -n podium-signing-key --value ([Convert]::ToBase64String($bytes)) -o none
# then restart the revision (above)
```

Wait for `Running` builds to finish first (library shows them; or `az containerapp job execution list -g rg-podium -n podium-builder`).

### GitHub App private key (`github-private-key`)

GitHub App settings → *Private keys* → *Generate a private key*. Store the downloaded PEM, then revoke the old key
in GitHub once the app has restarted:

```pwsh
az keyvault secret set --vault-name <kv> -n github-private-key --file podium-slides.YYYY-MM-DD.private-key.pem -o none
```

Installation tokens are minted per request from this key and are never persisted; nothing else changes.

### OAuth client secret (`github-client-secret`)

GitHub App settings → *Client secrets* → *Generate a new client secret*. Store it, restart, then delete the old
secret in GitHub. Signed-in sessions are unaffected (they are cookies protected by DataProtection, not by this secret).

### Webhook secret (`github-webhook-secret`)

Generate a random value, set it in Key Vault **and** in the GitHub App's webhook settings, restart. Deliveries sent
between the two changes fail signature verification (401) and show up as failed deliveries in the App's *Advanced*
tab; redeliver them from there, or push again.

### DataProtection key (`podium-dataprotection` in Key Vault)

Create a new key version (`az keyvault key rotate --vault-name <kv> -n podium-dataprotection`). New key-ring entries
are wrapped with the new version; existing ones keep unwrapping with the version they were created under, so sessions
survive. Disabling old versions logs everyone out.

### Storage access

There are no storage keys in use (shared-key access is disabled on the account; everything goes through managed
identities and short-lived, container-scoped SAS for the builder, signed with a user delegation key). Nothing to rotate.

### GitHub Actions deploy identity

OIDC federated credentials on the `id-podium-deploy` user-assigned identity; there is no secret. If the repository is
renamed or forked, re-run `infra/deploy.ps1 -Phase foundation` from the new repository (`-GitHubRepository owner/repo`):
it registers the branch, environment and id-form subjects GitHub presents.

## Telemetry and alerts

Requests, dependencies and exceptions go to Application Insights (`appi-podium`, workspace-based) through
OpenTelemetry. Three alert rules e-mail the budget address: web container terminated / probe failed (crash loop),
three or more failed builds in an hour, ten or more 5xx responses in 15 minutes. Alerts, the action group and App
Insights are all in `infra/foundation.bicep`.

## Letting the room in

Deck visibility applies to the plain URL: a Private or Shared deck asks visitors to sign in. The way to let a whole
room follow a talk is a **live session**: it mints a share link that admits anyone, plus a six-character join code
(`/j/ABC-123`, letters/digits that cannot be confused when read aloud, 887 million combinations) that only resolves
while the session is live. Ending the session revokes both, and every socket admitted through the link is closed
(code 4410) so the room's screens show "this session has ended" at once; revoking any share link closes its sockets
the same way. Codes and deck entry are rate limited per client address at 300/min so a conference room behind one
NAT fits; the link ids themselves are 144-bit random. View tokens on the external origin name the link that admitted
the viewer, so a revoked link ends that access immediately rather than at the token's 12-hour expiry. `/j` is the
page where the room types a code (`/j?code=abc234` redirects to `/j/ABC-234`); it is what the join QR opens before a
session is live, so a rehearsed join screen leads somewhere sensible without admitting anyone.

## Sync protocol (v3)

Every deck window and the phone remote talk to `/ws/sync/{slug}`. The server decides who may publish (owner and
*Present* grantees); viewers only receive. Presenting sockets declare a role: `presenter` (the Slidev presenter
view), `play` (a deck window such as the projector) or `remote` (the phone). Commands that must run exactly once
(`nav`, `pointer`, `timer`) are delivered to the *primary* deck window only: the presenter view when one is
connected, otherwise the longest-connected play window; everything else follows through the relayed shared state.
The presenter's `screen` (blackout, message or the join screen) is replayed to every newcomer and each window decides
what to show: deck windows go dark, presenting deck windows (the projector) show the join screen, the presenter view
and the remote do neither, and the room's phones keep their slides under a join screen. Session start/plan/end and
the talk clock starting are pushed as `session` messages (full details to presenters, a live flag to viewers), so
nothing polls. `{"t":"clock","op":"start"}` from a presenting socket starts the live session's talk clock, and so
does closing the join screen (`screen` back to `none`; switching to a blackout does not).

Who provides the window side:

- **Slidev**: the addon bundled by the builder (`builder/addon`, protocol in a `podium-addon` meta tag). It carries
  no UI; it exposes `window.__podium` to Podium's server-served `/_podium/live-ui.js`, which draws the pill, HUD,
  blackout, laser dot and toasts. UI changes therefore ship with the web app; only protocol changes rebuild decks.
  Decks built with an older addon keep their built-in pill until the hourly builder-upgrade check rebuilds them.
  Decks with `routerMode: hash` take their route from the hash alone, so the addon carries Podium's path links
  (`/d/<slug>/5`, `/presenter/`, `/overview/`) over to the hash, and the builder's slide sheet steps through the slides
  with Slidev's own navigation instead of loading `/<n>` (`tests/smoke/slidev-routing.mjs` checks both).
- **presenterm**: `/_podium/bridge.js` + `/_podium/presenterm.js`, injected when the page is served, drive the
  export's own script with synthetic key events and observe which slide is shown.
- **PowerPoint / PDF**: the builder renders pages to `site/pages/NNN.jpg` (pdftoppm, 1920 px wide) and writes a
  shell that `/_podium/pages.js` turns into a viewer. Without pdftoppm the browser's PDF viewer is used instead.

Rate limits: 40 messages/s per presenting socket (the laser sends at most 20/s), 5/s per viewer socket (handshake
only), 200 sockets per room, 256 KB per message.

## Live sessions and the deploy guard

Going live opens the room (`StartedAt`); the talk's clock (`ClockStartedAt`) starts with the talk: the first step
forward reported by a presenting window (a slide or a click), leaving the deck's join slide, closing the join screen,
or an explicit Start (remote, HUD, `startClock: true` on `POST /api/decks/{slug}/sessions`). Stepping onto the join
slide or back to the title is the room settling in. The countdown, the pace indicator, the recap's duration and
seconds per slide, the overtime end and the minimum length for attaching a recap to an event all run from the clock
(from going live when the talk never began). A server restart re-attaches the recorder of a session that was live.

A live session can ask Podium to hold its own deployments (per session, off by default). The workflow polls
`/healthz/live` and waits up to `DEPLOY_GUARD_MAX_WAIT_MINUTES` (repository variable, default 45; `0` disables), or
deploys immediately with the `force` input. Sessions end by themselves when no presenter has been connected for 15
minutes, 30 minutes past the planned length (counted from the talk's clock), or 4 hours after going live, so a
forgotten session never blocks for long. Deck builds are never affected by the guard.

## Audit trail, sessions and devices

Every mutating owner API call is recorded (actor, action, target, bounded details with passcodes masked, IP) and
shown per deck and on `/activity`; `GET /api/activity` returns the newest 100. Every login records a **device**
(browser/OS summary, address, signed in, last seen; table `devices`) and puts a random id in the cookie; the Sources
page lists them and *Sign out device* refuses that cookie from its next request on (30 s cache). *Sign out everywhere*
bumps a security stamp that invalidates every session cookie issued before it, including cookies from before device
tracking existed.

## Audience features

While a session is live, people admitted through the join code can react (six emoji), ask questions (optional
name, upvotes) and vote in polls the presenter starts from the phone remote. Per deck under *Share → Audience* (or
`audience:` in `.podium.yml`; defaults: everything on, reactions float across the projector); per session the
presenter can mute the room (`POST /api/decks/{slug}/sessions/audience`). `Podium:Audience:Enabled=false` switches it
off globally. Polls take final answers by default (the voter picks, then confirms); a poll created with *Voters may
change their answer* accepts a replacement vote while open. Presenters keep the session's poll history (`polls`
message) and can put any earlier result back on screen or reopen voting; one poll is in front of the room at a time. Server-side bounds: text ≤ 280 chars, names ≤ 24, reactions 1/s per client (burst 3) and 2000/min per
room, one question per 20 s and at most 5 open per client, 50 questions/min and 200 per session per room, 20 client
ids per address, one vote per client (changing is allowed), poll counts reach viewers only once shown. Everything is
rendered as text, snapshotted into the session every minute and written into its recap at the end (also as CSV from
the Analytics tab).

Join codes are limited per address (300/min) and process-wide (2000/min, HTTP 429 with `Retry-After`).

## Viewer locks

Per deck under *Share → Viewers* (or `viewers:` in `.podium.yml`): whether non-presenters may open the presenter
view and notes viewer (Slidev; default no) and whether, while a session is live, they may move past the presenter's
slide or open the overview (default no; looking back is always allowed). The server bounces presenter/notes/overview
URLs and announces the locks on the `live-ui.js` script tag (`data-locks`); the addon and the pages/presenterm
adapters enforce them for in-app navigation and explain with a toast. Courtesy locks only: the slides are part of
the bundle, so a determined viewer can still read them; notes are kept away by the notes-free build.

## Join screen

How to set it up as a deck author: [join-screen.md](join-screen.md).

`/d/{slug}/join.json` feeds the projector's join screen (<kbd>Q</kbd> on a presenting deck window;
`screen` mode `join` from the remote or the HUD), the deck's own join placeholders and the room's *Links* sheet. It
follows the deck's access rules like `session.json`: presenters get the code, the join URL and QR, the join slide and
the placeholder boxes; everyone else who may open the deck gets only the title, the speaker, the resources and the
talk page. It is not rate limited (a room behind one address loads it within seconds; viewers spread their requests
over 2.5 s once the session is live), talk and speaker are cached for 30 s, and the build's join facts once per build.
Like the other presenter tools it stays off the external origin.

- **QR codes**: `qr.svg?join=1` is presenter-only and never cached; before going live it encodes `/j`. `?talk=1` is
  the talk's public page (public, non-draft talks only) and `?resource=N` the Nth resource; both follow the deck's
  access rules and disappear when the deck turns them off.
- **Resources** merge the talk's `## Resources` (abstract.md), the deck's `resources:` (.podium.yml) and the matching
  event's `## Resources` (a submission dated within a day of the session, accepted, submitted or delivered, naming
  this deck or none), first URL wins, http/https only, at most 12; the projector lists five, the phones all of them.
  `join:` in .podium.yml (or *Share → Join screen*) turns resources, the talk-page QR and the speaker on or off.
- **Designed join slides**: Slidev's `notes.mjs` flags the slide whose frontmatter says `podium: join` (else the
  first containing `data-podium="qr"` or `"join"`) as `podium: "join"` in notes.json; `live-ui.js` fills every
  `[data-podium]` element (`qr`, `code`, `url`, `title`, `resources`, `talk-qr`, `join`) on presenting windows only
  and refills them when the session changes. For PowerPoint and PDF, `lib/placeholders.mjs --pdf` (as the deck user)
  lists each page's pictures without rendering anything (`pdfimages -list`); only pages showing a square raster image
  placed at least 8% of the page wide are rendered in grayscale at 1280 px (`pdftoppm -gray -f/-l`) and scanned with
  jsQR for QR codes that decode to `…/j#podium`, the image served at `/j/placeholder.png` (an SVG placed in a slide can
  become vector shapes in the PDF, so slides use the PNG; without pdfimages every page is rendered). On those pages a
  cheap pass looks for a QR finder pattern first, so pictures without one are never scanned by jsQR. Two codes of the
  same size side by side defeat jsQR's finder, so a page that shows a finder pattern but yields no code is scanned
  again in overlapping halves, quadrants and thirds. The detector prints how many pages it scanned of how many, and
  found boxes (fractions of the page, quiet zone included) go into slides.json as `join: [{slide,x,y,w,h}]`; the pages
  viewer covers them with the live QR on presenting windows. The join slide is recorded on the session when it
  starts, so stepping onto it does not start the talk's clock.

## Live state on owner pages

The deck page polls `/d/{slug}/session.json` every 5 s and the library polls `GET /api/sessions/live` every 15 s
while visible, reloading when a session started or ended elsewhere (phone remote, presenter view, auto-end), so the
desktop never shows a stale *End session* button.

## Talks

Talks are read during sync from trusted sources only: `abstract.md` makes its folder a talk (id `{repo}-{folder}`,
or `{repo}-{id}` when the file sets `id:`), the folder's decks become its members, decks elsewhere join through
`talk:` in `.podium.yml`, and `submissions/*.md` are its events (`deck:` resolves against the members by entry file,
then against every deck by path, slug or alias). `speaker.md` at the repository root is the speaker (one per
source). Both live in the `talks` table (speaker rows in the `speaker` partition) and are included in backups and
`export-data.ps1`. A talk whose folder disappears is archived and its decks lose their `TalkId`; Podium-side links
from a submission to a live session survive edits of the submission file because they are keyed by file name.

Rendering: all Markdown from the repository goes through `Podium.Web.Security.Markdown`, which escapes first and
adds markup afterwards (paragraphs, headings below `##`, lists, quotes, code, bold/emphasis, http(s)/mailto links);
author text can never become HTML, and every author-supplied URL is checked by `Markdown.SafeLink` before it lands
in an `href`/`src`. A `photo:` that names a file in the repository is served from `/talks/photo/{owner}/{repo}`
(read through the GitHub App, image signatures only, 3 MB cap, `nosniff`, cached per commit) so private
repositories work and no third-party host appears in the CSP.

Public exposure is opt-in per talk (`public: true`, not `draft`); non-owners see only those talks, only their
`accepted`/`delivered` events and only Public decks; `/talks` is 404 for visitors when nothing is public.
`/talks/{id}/cfp.md|.txt` (owner) is the CfP pack; `/api/talks/search?q=` (owner) searches titles, abstracts, parts and
events. `/decks/{slug}/compare/{other}` (owner) aligns two decks by slide text (`DeckCompare`: weighted LCS over word
sets, 0.45 to align, 0.97 to call identical) with sprites from the slide sheets.

Session auto-link: when a live session ends (not a rehearsal, 5 minutes or longer) on a deck that belongs to a talk,
the submission dated within a day of it (day precision only) with status accepted/submitted/delivered that names this
deck or none, and that has no session yet, gets `SessionId`/`SessionDeckSlug`; the timeline then shows the recap next
to the event. Podium never edits repository files.

## Builder checkout

The builder never clones a whole repository: `git fetch --depth 1 --filter=blob:none` of the commit plus a sparse
checkout (`--cone <deck folder>` for Slidev/presenterm/static decks, `--no-cone <file> <file>.pdf` for PowerPoint/PDF
decks), so an archive of a hundred presentations costs each build one file. The one-shot credential header is passed
to the checkout too (git fetches the sparse blobs lazily) and `.git` is deleted before any deck code runs.

## Slidev PDF exports

`builder/kinds/slidev.mjs` preloads `addon/pdf.mjs` in the deck's `slidev export` process. Slidev uses Chromium's
screen styles for PDF. The hook makes each printed slide an indivisible box so Chromium can't move part of a
transformed group onto the next page. It requests `prefers-reduced-motion: reduce` before components mount and
finishes finite CSS and Web Animations just before printing. Slidev still handles click steps and PDF links.

For a component that uses JavaScript timers to reveal content, render the completed state when
`matchMedia('(prefers-reduced-motion: reduce)').matches` is true. For asynchronous content, Slidev's
`data-waitfor=".ready"` on a container waits for a visible descendant matching `.ready`. The regression test
(`tests/smoke/slidev-pdf.mjs`) checks text positions and rendered pixels in an actual export using Poppler.

## Document dates and image repair

PowerPoint and PDF builds report the file's own dates (`docProps/core.xml` read with `builder/lib/zip.mjs`;
`pdfinfo -isodates`) as `authoredAt` (last saved) and `documentCreatedAt`; the server keeps values between 1990 and
tomorrow on the build and copies them to the served deck (`Deck.AuthoredAt`, `DocumentCreatedAt`; `SavedAt` falls
back to the last commit). Everything that orders decks (library, gallery, shared-with-me, talk pages) uses `SavedAt`.
A builder upgrade rebuilds every deck, which is how existing decks acquire their dates.

Before a presenterm export the builder walks the entry file's `![](...)` references (`builder/lib/images.mjs`): a
reference that only differs in case from the file on disk is copied under the referenced name inside the build
workspace (notice annotation at the line; the repository is never modified), a reference with no file gets a
1280x720 placeholder rendered with the bundled Chromium (warning annotation). References that leave the deck folder
are reported and left alone. Slidev decks keep their existing post-build asset lint.

## Backups and export

A scheduled Container Apps Job (`podium-backup`, daily at 03:15 UTC) runs the web image in `export` mode with the web
identity and writes every table as JSON to the `backups` container (`<timestamp>/<table>.json`); a lifecycle rule
deletes runs older than 30 days. Trigger one manually with `az containerapp job start -g rg-podium -n podium-backup`.
For an ad-hoc local copy:

```pwsh
./scripts/export-data.ps1 -ResourceGroup rg-podium -Out ./export            # tables as JSON
./scripts/export-data.ps1 -ResourceGroup rg-podium -Out ./export -IncludeArtifacts   # plus served builds
```

Requires *Storage Table Data Reader* (and *Storage Blob Data Reader* for artifacts) on the storage account for the
signed-in user. Artifacts are reproducible from the repositories at any time (a rebuild recreates them), so the
tables are the part worth keeping.

## Re-running infrastructure deployments

`infra/deploy.ps1` keeps whatever image the web app and builder job currently run (CI deploys pinned digests); the
`:latest` tags are only used when a resource does not exist yet. Pass `-WebImage`/`-BuilderImage` to override.
The Key Vault has purge protection on (irreversible), `main` rejects force-pushes and deletion, and every GitHub Action
is pinned to a commit SHA (Dependabot bumps the pins).

## Scaling

- One replica stays warm by default (`infra/deploy.ps1 -Phase app -MinReplicas 1`; also the Bicep default). On the
  Consumption plan a replica that sits at the minimum count and serves no requests is billed at the idle rate
  (0.000003 USD per vCPU-second and per GiB-second after the monthly free grant): about 10 USD a month at 0.5 vCPU /
  1 GiB, a little more when the one-minute maintenance tick trips the active threshold (0.01 vCPU or 1 KB/s in).
- `-MinReplicas 0` scales to zero after `scaleToZeroAfterSeconds` (30 min) of no traffic for a few dollars less.
  Measured cold start on prod (system logs, three starts on 2026-10-12): 11-14 s from the KEDA trigger to "pulling
  image" (sandbox allocation), 3-6 s image pull (76 MB chiseled image), ~3 s create/start, then 1-5 s until Kestrel
  listens and 1-3 s for the first request (key ring, table bootstrap). Only the last two are the app's; the rest is
  the platform.
- Do not keep a replica alive with pings, a cron scaler or a very long cooldown: a replica above the minimum count,
  or one that handles requests, is billed at the active rate (0.000024 USD per vCPU-second), eight times the idle rate.
- A smaller always-warm replica (0.25 vCPU / 0.5 GiB) would cost about 4 USD a month before active usage and other
  services. Size it using both the process metrics and Container Apps' `WorkingSetBytes`; process RSS alone does
  not describe all memory charged to the replica. See the measurements and workload limits below.
- Builds run `Builder:MaxConcurrentBuilds` (3) at a time; the rest wait and start as slots free up. Raise it for large
  installations; each build is one job execution (2 vCPU / 4 GiB).

### Memory

What the web app needs was measured, not guessed (October 2026):

- `tests/smoke/memprofile.mjs` drives one browser through the real use: a library of 112 decks with density, group
  and search switches, deck pages with every tab, share links opened anonymously, talks, compare, presenting to N
  anonymous windows through the relay with the phone remote (navigation, laser, blackout) in repeated loops, a live
  session with N people joining through the code, reacting, asking and voting in two polls, then everyone leaving.
  Each participant has separate cookies/storage and a test forwarded IP. Missing connections, reactions, questions
  or votes fail the run. It reads `/dev-mem` (Development only, next to `/dev-seed`) with natural GC during the workload;
  baseline/final forced collections compare retained heaps. The optional `collect` input enables per-step forced GC
  for diagnostic comparisons. The **Memory profile** workflow (`memprofile.yml`, run it
  from the Actions tab) runs the real image under `docker --memory/--cpus`, which is what Container Apps enforces,
  and reads the kernel's cgroup v2 `memory.peak` and `memory.events`, alongside the process metrics and OOM status.
- The initial Linux runs (0.5 vCPU, limits of `512m` and `1g`) had process RSS of 139-189 MiB and a post-forced-GC
  heap of 8-14 MiB, with no OOM. The reported **98 MiB** was Docker stats' cache-subtracted usage, not the cgroup's
  full peak. These runs also shared cookies between audience tabs and suppressed some interaction failures;
  they do not establish the memory cost of 40 independent participants. Forced GC is useful for retained-heap
  comparisons, but understates the natural operating high-water mark.
- **Corrected run, 2026-10-26 ([Actions 40403275097](https://github.com/MoaidHathot/Podium/actions/runs/40403275097)):**
  0.25 vCPU / 512 MiB, 112 library decks, 40 independent viewers followed by 40 independent room participants,
  a phone-sized remote, three navigation/laser/blackout loops, private share links and all management tabs.
  Assertions confirmed 120 reactions, 40 questions and 40 votes in each of two polls. Natural GC ran between
  baseline and final checks. Sampled process working set peaked at **204.1 MiB**, GC committed at **32.9 MiB**,
  and the last-collection heap at **17.9 MiB**; the final forced collection measured **11.8 MiB**, against an
  **8.4 MiB** seeded baseline. Kernel cgroup `memory.peak` was **113.6 MiB**, with zero limit hits and zero OOM events.
  RSS and cgroup charging differ, including how shared/file-backed pages are accounted for; neither number should
  be substituted for the other. The workflow passed with no page errors. This exercises the PDF/pages-viewer
  presentation runtime against local artifacts/memory storage; mixed deck metadata in the library does not make
  it a test of every Slidev/presenterm runtime or Azure's storage/telemetry overhead.
- **Production follow-up, 2026-10-12 through 2026-10-26:** about 20,100 one-minute snapshots, deduplicated by
  instance/time/metric/dimension. The heap metric has five generation dimensions; sum those before calculating
  heap percentiles. The earlier "13 MB live heap" report was a single-generation value, not the total. The metric
  describes the last collection and includes fragmentation; it is not an instantaneous live-object measurement.

  | Metric | Median | 99th percentile | Maximum |
  |---|---:|---:|---:|
  | Process working set | 273.1 MiB | 300.5 MiB | 318.5 MiB |
  | GC committed memory | 81.7 MiB | 89.2 MiB | 93.8 MiB |
  | GC heap, all five generations | 52.1 MiB | 67.7 MiB | 76.6 MiB |
  | Container Apps working set (5-minute maxima) | — | 376.7 MiB | 389.6 MiB |

  Container CPU averaged 6.6 millicores; the 99th percentile of five-minute maxima was 16.5 millicores and the
  largest reported maximum was 124.4 millicores. These aggregate samples do not capture every short spike.
  No OOM or scale-to-zero events were recorded in this window. Day-to-day memory stayed bounded rather than
  growing continually. Actual presentation traffic was light: five remote-page requests, one Slidev presenter
  request, 227 deck/asset/download requests and 882 session-API requests, with no recorded join-code traffic or
  full rebuild in the window. The older 462 MiB rebuild-period peak predates the GC telemetry, so attributing it
  specifically to spare GC headroom was not supported by measurements.
- **Sizing conclusion:** the previous process-RSS/GC thresholds (350/150 MiB at p99) pass. A monitored 512 MiB
  trial is plausible for the observed workload, but the replica-level maximum leaves only about 122 MiB spare
  and the heavy presentation/rebuild combination has not been measured in production. Keep 0.5 vCPU / 1 GiB
  while checking that combination; the two-week figures alone do not justify a guarantee against OOM.

  Re-run the dimension-aware query (also in `scripts/memory-profile.kql`):

  ```kusto
  let snapshots = AppMetrics
  | where TimeGenerated > ago(14d)
  | where Name in ('dotnet.process.memory.working_set',
      'dotnet.gc.last_collection.memory.committed_size', 'dotnet.gc.last_collection.heap.size')
  | extend Value = Sum / todouble(ItemCount), Generation = tostring(Properties['gc.heap.generation'])
  | summarize Value = max(Value) by TimeGenerated, AppRoleInstance, Name, Generation;
  snapshots
  | summarize Value = sum(Value) by TimeGenerated, AppRoleInstance, Name
  | summarize Samples = count(), P50MiB = percentile(Value, 50) / 1048576,
      P99MiB = percentile(Value, 99) / 1048576, PeakMiB = max(Value) / 1048576 by Name
  ```

  If the local `az monitor log-analytics query` extension fails to import `pkg_resources`, the same KQL can be sent
  through `az rest --method post --resource https://api.loganalytics.io` to
  `https://api.loganalytics.azure.com/v1/workspaces/<workspace-id>/query`, with a JSON body containing `query`.

### What a start does

Kestrel listens first; `StartupWarmup` then creates every table (`TableClients.KnownTables`, concurrently) and loads
the data-protection key ring (blob + Key Vault unwrap) while the readiness probe already passes - 118 ms on prod for
all of it. Data protection's own start-up filter, which did the key-ring load before the server listened, is removed
in `Program.cs`. `MaintenanceService` starts its one-off work (search index, installation discovery, rules re-sync)
two seconds after the first served request or after 20 s, so it never competes with the first page.

ReadyToRun was measured and not adopted: `PublishReadyToRun` grows the publish output from 15.9 to 36.4 MB
(linux-x64) for no measurable change in start-to-listen (median 1.19 s JIT vs 1.20 s R2R over five runs, memory
storage, Production environment). The shared framework is already precompiled and the app's own start-up code is
small; the larger image would only lengthen the pull.

## Page weight on phones

The ingress does not compress, so the app does (Brotli/Gzip for HTML, CSS, JS, JSON, SVG, Markdown): a library of a
hundred decks is ~600 KB of HTML and 37 KB on the wire. The deck page (`/decks/<slug>`) opts out of HTTPS compression
because it prints share-link ids and the join code (BREACH needs a compressed body with a secret and attacker-chosen
text; every other page echoes no free text, and the antiforgery token and CSP nonce are fresh per response). Cards
load the 640x360 thumbnail (`/d/<slug>.jpg?size=sm`; builds from before it existed answer with the full 1280x720 one)
and off-screen cards are not laid out or painted (`content-visibility: auto`). `POST /dev-seed?bulk=110` (memory
storage) fabricates a library of that size; the smoke test measures a density switch on a 4x-throttled phone against
it (`tests/smoke/smoke.mjs`).

The phone remote draws the current and next slide from per-slide previews (960 px JPEGs, typically 50-150 KB, at
`/d/<slug>/_podium/previews/<n>.jpg`, presenters only, `private, max-age=86400` under a `?v=<build>` key) and fetches
the slide after next ahead, so moving on swaps images from the cache. Slidev previews are the slide-sheet screenshot
taken at device scale 3; the other kinds render the PDF at 960 px. The 320 px sheet tile is drawn underneath while a
preview loads, and is all the remote shows for a build made before previews existed (or one that dropped them to stay
within its output budget).

## PowerPoint rendering fidelity

Podium prefers a same-named PDF beside a `.pptx`. Use PowerPoint's native export for presentations whose theme
colours, fonts or artwork differ in LibreOffice. `scripts/export-powerpoint-pdf.ps1` creates those sidecars on
Windows with PowerPoint installed, using read-only scratch copies, print quality and visible slides only. It
preserves accessibility tags and uses PowerPoint's font-embedding/bitmap fallback. Refresh the sidecar whenever
the PPTX changes (`-Force` replaces an existing PDF). The original PPTX remains the downloadable source; the PDF
feeds the viewer pages, thumbnails, slide sheet and extracted text. The detector treats the pair as one deck and
sync queues a rebuild when the sidecar changes.

Reproduced on the Dapr / Hasoub Garage 2022 deck: its embedded flat-grey bitmap patches are RGB `63/63/63`.
PowerPoint renders the themed slide background to the same colour, while LibreOffice 24.2 exported it as
`69/69/69`, making the patches visible as rectangles. The title's `Calibri Light` was replaced by `Noto Sans`,
making it wrap onto two lines. Native
PowerPoint PDF plus Poppler restored matching `63/63/63` samples and the one-line title; the output has 70 visible
slides, excluding the original hidden slide. Native PDF sidecars were generated for the five Dapr variants.

## Builder image updates and per-kind rebuilds

The builder image is identified by the git tree hash of `builder/`. A deploy whose `builder/` is unchanged reuses the
existing image, so web-only deploys do not rebuild decks. Which decks a builder change rebuilds is decided per kind:
`builder/fingerprint.mjs` lists the files that build each kind (common: orchestrator, `lib/shared.mjs`, annotations,
sheet, package files, Dockerfile, entrypoint; Slidev: `kinds/slidev.mjs`, `notes.mjs`, `thumb.mjs`, `addon/`;
presenterm: `kinds/presenterm.mjs`, `lib/images.mjs`, `thumb.mjs`; PowerPoint/PDF: `kinds/files.mjs`, `lib/docdates.mjs`,
`lib/zip.mjs`, `lib/placeholders.mjs`; static: `kinds/static.mjs`, `thumb.mjs`) and hashes them. `deploy.yml` puts the result on the builder job
as `PODIUM_BUILDER_FINGERPRINTS=slidev=...,presenterm=...`; the web app reads it from the job template, stamps every
build with the version of its kind (`slidev=1d6a...`) and rebuilds a deck on the hourly check (or at start) only when
that version changed. A builder without the variable falls back to the image reference for every kind. The unit test
in `builder/tests/fingerprint.test.mjs` fails when a kind module imports a file its fingerprint does not cover.

Sync rules (how deck records are derived from a repository: titles, tags, talk membership, variants) are versioned
by `DeckSyncService.RulesVersion`; a deploy that bumps it re-syncs every source once at start (`sync:rules-version`
in the settings table), so existing records follow the new rule without a push. Bump it whenever a derivation rule
changes.

## GitHub check runs

Builds are mirrored as check runs (`Podium / <deck title>`) on the commit when the App has **Checks: read & write**
and the installation has accepted that permission (GitHub → *Settings → Applications → Installed GitHub Apps →
Podium → Configure* shows the pending request). Without it the first attempt gets a 403 and the observer disables
itself until the app restarts (`GitHub check runs disabled` in the console log; `GitHub check runs active` once it
works). Clicking **Re-run** on a check run rebuilds the deck from its current commit; the `check_run` webhook event
must be subscribed for that. New Apps created with `scripts/github-app-manifest.ps1` have both from the start.

## Checking on things

```kusto
// builds finished in the last day
ContainerAppConsoleLogs_CL
| where ContainerAppName_s == "podium-web" and Log_s has "finished:"
| project TimeGenerated, Log_s | order by TimeGenerated desc

// web restarts / crash loops
ContainerAppSystemLogs_CL
| where ContainerAppName_s == "podium-web" and Reason_s in ("ContainerTerminated", "ProbeFailed")
| project TimeGenerated, Reason_s, Log_s
```
