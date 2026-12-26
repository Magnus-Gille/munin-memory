# Astras granskning av hypotes v3

> Namn på kunder, privata projekt och interna värdnamn är borttagna i den här publika kopian.

2026-12-26 · Gemini (Astra) · Underlag: `main` (`d0fb6ca`, PR #464) med `hypotes-v3.md`, `hypotes-v2.md`, `hypotes-v1.md`, `fable-granskning.md` och `uppdrag-till-astra.md`, källkoden i `munin-memory`, ärendena MUNIN-441, 454, 465, 466, 467, 471 och 472 samt läsningar i produktion som principalen `gemini`. Inget har skrivits till Munin eller Plane.

Fynden står i viktighetsordning. Varje fynd anger belägg och föreslagen ändring till v4.

## Fynd i viktighetsordning

### 1. Munins eget verktygsschema förbjuder sedan 14 november agenter att uppdatera status vid vanligt arbete

- **Belägg:** Fable gissar att `projects/munin-memory/status` (6 256 tecken) slutade uppdateras på grund av sin längd (`fable-granskning.md:48-51`). Men både `projects/munin-memory/status` (`updated_at: 2026-11-14T21:55:33Z`) och statusen för ett infrastrukturprojekt (`updated_at: 2026-11-14T13:15:16Z`, 6 729 tecken, tre nya merge-/deploy-loggar bara 25–26 december men orörd status sedan 14 november) stannade exakt den dag v0.7.3 (MUNIN-434) rullades ut. I den releasen skrevs verktygsschemat för `memory_update_status` om i `src/tools.ts:7395-7425` (dokumenterat i `benchmark/tool-surface/REPORT.md:44`):
  - Verktygsbeskrivningen (`src/tools.ts:7397`): *"Call it only when phase, work, blockers, next steps, lifecycle or review horizon actually change — not after every `memory_log`"*.
  - `current_work` (`src/tools.ts:7414-7416`): *"Only what the user stated, not your own plans."*
  - `next_steps` (`src/tools.ts:7421-7425`): *"Only steps the user stated, never your own suggestions."*
  När agenter kör autonoma pass (`/goal`, PR-merge, driftsättning) har Magnus inte dikterat ny `current_work` eller nya `next_steps`. En agent som följer schemat *får inte* uppdatera dessa fält med slutfört arbete. En skrivpåminnelse i `memory_log` utan schemaändring skapar två motstridiga serverinstruktioner i samma tur.
- **Föreslagen ändring:** Ta bort *"Only what the user stated..."* i `src/tools.ts:7415-7425` innan påminnelser eller statusuppdateringsvilja mäts. Tillåt verifierade lägesfakta (men inte spekulativa agentplaner) och kräv kompakt pekarformat (<1 KB) för kodprojekt.

### 2. "Tunt Munin" och nischen "kontinuitet mellan ytor" krockar med Librarian-taket i koden

- **Belägg:** `hypotes-v3.md:35-50` bygger på att (a) nischen är kontinuitet mellan *projektchatt, molntråd, lokal session och agenter från andra leverantörer*, (b) Steg 1 utan AI-modell *"fungerar även för kunduppgifter"*, och (c) ett tunt Munin kan släppa kodprojektens nuläge och främst bära *kunder, personer, beslut med skäl och preferenser*. Kontroll mot koden och produktions-MCP visar att dessa två mängder nästan inte överlappar:
  - `clients/*`, `people/*` och `business/*` har klassificeringsgolvet `client-confidential` (`src/librarian.ts:105-107`).
  - **Alla OAuth-anslutningar** (projektchatt, molntrådar, webb/mobil) hårdkodas till `transportTypeHint: "consumer"` i `src/oauth.ts:608-610`, vilket sätter taket till `internal` (`src/access.ts:67-71`, `src/access.ts:125-157`).
  - **Alla `agent`-principaler** (t.ex. `gemini`) har som standard taket `internal` (`src/access.ts:60-65`). Verifierat live i produktion: `memory_orient` som `gemini` returnerar `transport_type: "consumer"`, `max_classification: "internal"` och `redacted_dashboard_count: 49`.
  - Varken molntrådar, OAuth-projektchattar eller `gemini` får alltså läsa `clients/*` eller `people/*` alls; det får bara lokal `stdio` och `owner` över `dpa_covered`-bearer (Mac-bryggan när Macen är på).
- **Starkaste fallet för "tunt Munin" respektive "automatisk fångst först":**
  - *Tunt Munin:* I kodsessioner finns sanningen redan i `git log`, `.deployed-commit` och Plane. Långa statusar (6–9 KB) duplicerar SHA:er, testantal och worktrees (MUNIN-467) som åldras på timmar — och driftsättningen 11 december lyckades trots gammal status eftersom agenten läste logg och repo. Om `projects/*/status` krymps till **fast pekare (repo, driftsnod, Plane-projekt) + aktiva tvärhinder som inte syns i git** (t.ex. ett bokat underhållslås på en delad maskin) + serverns loggsvans, försvinner dubbelskrivningen vid källan. Men på grund av Librarian-taket får tunt Munin inte betyda att `projects/*` töms på beslut och överlämningar — `projects/*` och `decisions/*` (`internal`) är det *enda* minne som faktiskt får korsa moln-, OAuth- och leverantörsgränserna.
  - *Automatisk fångst först:* En eftersläpande status är ett representationsfel med befintlig reservväg (loggarna ligger redan i `entries` och hittas av `memory_query`). Ett ologgat ägarbeslut i en chatt eller molntråd saknas däremot överallt — varken loggsvans, skrivpåminnelse (som bara triggar när agenten *redan* anropar `memory_log`) eller tunt Munin kan återskapa det som aldrig skrevs. Om fångstgapet är stort optimerar Steg 1 det som redan finns i databasen medan den verkliga informationsförlusten sker före databasen.
- **Föreslagen ändring:** Gör uppdelningen explicit i v4: över `consumer`-ytor (OAuth/moln/`gemini`) bär Munin `internal`-kontinuitet (`projects/*`, `decisions/*`, `meta/*`); `clients/*` och `people/*` är lokal/`dpa_covered`-kontinuitet. Gör "tunt nuläge" (<1 KB pekare + icke-git-hinder + loggsvans) till huvudregel för `projects/*/status`, inte bara ett sidoalternativ.

### 3. Taggfiltret "beslut och milstolpar" tappar över hälften av verkliga projektloggar i produktion

- **Belägg:** `hypotes-v3.md:12-13` (och [MUNIN-466](https://tickets.gille.ai/gille/browse/MUNIN-466/)) begränsar lässvansen och skrivpåminnelsen till *"beslut och milstolpar"* (`decision`, `milestone`, i ärendet även `blocker`/`correction`). I `projects/munin-memory` bär alla 12 loggar sedan 14 november `decision` eller `milestone`. Men bland de 20 senaste loggarna i produktion (25–26 december) saknar **5 av 8 faktiska projektloggar samtliga dessa fyra taggar** — de är i stället taggade med t.ex. `["<ticket>", "completed", "pr-merged"]`, `["deploy-hold", "<ticket>", "pr-merged"]`, `["handoff", "topic:wave2"]`, `["bugfix", "topic:wave2"]` och `["topic:release", "topic:report"]`.
  Maskinbruset som man vill slippa ligger *inte* i `projects/*` eller `clients/*`, utan i egna namnrymder (`maintenance`, `maintenance/os/*`, `infrastructure/alerts`, `validation`, `experiments/hugin/cadence-log-*` — 9 av de 20 senaste loggarna).
- **Föreslagen ändring:** Ta bort taggfiltret i Steg 1. Räkna och visa *alla* aktuella, läsbara loggar i den spårade namnrymden (`is_current = 1`, exklusive `code_health_records`, `src/migrations.ts:1400-1406`) som skrivits efter `status.updated_at`.

### 4. Läsmätningen i Steg 0 och grindarna (10 %, sex svar, 30 %) kan inte ge ett rent nej i nuvarande utformning

- **Belägg:**
  1. **Hur `opened_result` faktiskt loggas:** `memory_orient` anropar `logRetrievalEvent` med `resultIds: []` (`src/tools.ts:9058-9066`) och uppdaterar `retrieval_sessions.last_event_id` (`src/db.ts:3655-3661`). Ett `memory_read` eller `memory_read_batch` (`src/tools.ts:11554-11560`, `src/tools.ts:11637-L11643`) loggar därför `opened_result` även efter `memory_orient` — **men bara inom `RETRIEVAL_CORRELATION_WINDOW_MS = 5 min`** (`src/db.ts:3515-3516`, `src/db.ts:3685-3711`). Samtidigt filtrerar `memory_insights` bort `memory_orient` helt via `WHERE rev.tool_name IN ('memory_query', 'memory_attention') AND json_array_length(rev.result_ids) > 0` (`src/db.ts:3852-3855`). Varje `memory_read` efter >5 minuter (eller utan föregående `orient`/`query`) tappas tyst, eftersom varken `tool_calls` (`src/db.ts:3937-3949`, sparar inte `namespace`/`key`) eller `audit_log` (loggar aldrig läsningar) registrerar vilken post som lästes. Dessutom delar alla HTTP-anrop utan `mcp-session-id` på samma `clientId` (t.ex. `"legacy"`, `src/index.ts:521-525`) en 30-minutershash som `analyticsSessionId` (`src/index.ts:596-603`, `src/index.ts:1047-1048`).
  2. **Urvalsfel mot gamla statusar i `memory_orient`:** I kompakt `memory_orient` visas bara topp 10 aktiva statusar (`src/tools.ts:8530-8531`). En status från 14 november har redan ramlat *ut* ur topp 10 i `dashboard.active` just därför att `status.updated_at` är gammal — vilket sänker öppningsfrekvensen för precis de projekt som ligger efter sina loggar.
  3. **10 %-grinden och 60-dagarsregeln för vilande projekt:** Eftersom v3 själv beskriver läsmåttet som en *"undre gräns"* kan ett utfall under 10 % alltid skyllas på mätbortfall; grinden kan aldrig ge ett rent nej. Av samma skäl går det inte att definiera "vilande" som *"utan läsningar på 60 dagar"* (`hypotes-v2.md:39`) ur dagens tabeller.
  4. **"Minst sex fler rätta svar netto på upp till 20 statusar" (Steg 1):** (a) Om hela databasen bara har ~8–12 genuint eftersläpande aktiva statusar kräver +6 netto 50–75 % utslag på totalpopulationen. (b) Skrivs frågorna *utifrån* de saknade loggarna reduceras Arm B ("status + nyare loggar") till ren läsförståelse av bifogad JSON-text. (c) Arm C (*"utan Munin, med repo och Plane"*) finns bara för kodprojekt, inte för `clients/*` eller `people/*`; blandas de i samma nämnare mäts två skilda domäner. (d) Kravet *"tydligt fler uppdaterade statusar än under de 30 dagarna före"* saknar nämnare och kan inte läsas ur `entries` (som skriver över `updated_at` på plats); det måste mätas ur `audit_log` normaliserat per skriven projektlogg.
  5. **"30 % av Magnus 50 senaste beslut saknas" (Steg 0/3):** Utan stratifierad urvalsram över ytor blir måttet skevt — hämtas 50 beslut ur lokala kodsessioner mäts den mest välskötta ytan medan chatt- och molntrådar missas. Vid `n = 50` har 15/50 (30 %) dessutom ett 95 % konfidensintervall på cirka 18–45 %.
- **Föreslagen ändring:**
  - Stryk 10 %-grinden på `opened_result`. Mät i Steg 0 exakt i `entries` + `audit_log`: (a) antal aktiva spårade namnrymder med `loggar > status.updated_at`, och (b) kvoten `status-skrivningar / projektloggar` per vecka före respektive efter 14 november.
  - Definiera "vilande" rent deterministiskt på *aktivitet*: ingen ny logg och ingen statusändring på 45–60 dagar.
  - Renodla Steg 1-provet till **kodprojekt** (t.ex. 15 återupptagningsfrågor formulerade *före* granskning av loggsvansen) i tre armar: A = dagens Munin med fri verktygsanvändning, B = Munin med loggsvans, C = enbart repo + `.deployed-commit` + Plane. Om C ≈ B vinner tunt Munin för kodprojekt.
  - Stratifiera de 50 ägarbesluten (25 chatt/moln + 25 lokala kodsessioner).

### 5. Loggar i statussvaret medför fyra risker: tokeninflation, behörighetsläckage, `redaction_log`-storm och auktoritetssmitta

- **Belägg:**
  1. **Tokenkostnad och `max_chars`:** Varken `memory_read` eller `memory_read_batch` finns i `COMPACTORS` (`src/surface.ts:163-169`). JSON-svar kostar ~2,1 tecken/token (`benchmark/tool-surface/REPORT.md:16`) och skickas om på varje efterföljande varv i samma tur (`src/surface.ts:4-6`). En status på 6–9 KB + 5–10 hela loggar lägger på tusentals tokens per varv (och multipliceras i `memory_read_batch`), samtidigt som `max_chars` i `serializeEntry` (`src/tools.ts:1299-1305`) bara kapar `entry.content`.
  2. **Sekretess och behörighet:** En status i `projects/<x>` är normalt `internal`, men en enskild logg i samma namnrymd kan vara `client-confidential`/`client-restricted` eller en hanterad `code_health_records`-rad (`src/tools.ts:11674-11676`). Beräknas `logs_since_status` *före* `canRead` + `classificationAllowed` läcker antalet konfidentiella händelser över zongränsen (brott mot `AGENTS.md`: *"authorize sources before computing or returning data"*).
  3. **Skrivförstärkning till `redaction_log`:** Filtreras svansen via `filterDerivedSources` (`src/tools.ts:1357-1383`) skriver varje `memory_read` över en `consumer`-anslutning en ny rad i `redaction_log` (365 dagars retention, `src/index.ts:66`) per bortfiltrerad logg.
  4. **Förgiftade loggar bredvid statusen:** `shouldWrapAsUntrusted` (`src/tools.ts:1039-1043`) lindar bara in poster med `untrusted`/`source:external`, `⚠`-markörer eller träff i den rådgivande `scanForInjection`. Enligt `docs/untrusted-content-boundary.md:67-71, 121-125` passerar otaggad semantisk injektion som betrodd text. Loggar har lägre skrivtröskel än status (append-only, ingen CAS, och är mål för fångst i Steg 3). Visas loggsvansen som *"rättelsen av statusen"* får nyaste logg automatiskt status-auktoritet. Och läggs svansen *bara* på `memory_read` hjälper den inte i `memory_orient`, där projektet redan ramlat ur topp 10.
- **Föreslagen ändring:**
  - Kör `canRead` + `classificationAllowed` (och exkludera `code_health_records`) **innan** `logs_since_status` räknas.
  - Returnera på `memory_read` (endast för `key === "status"`, utan `as_of`, i spårade namnrymder; ej fulltext i `memory_read_batch`) `logs_since_status` + högst **3–5 förhandsvisningar** à max 240 tecken (totalt tak ≤ 1 000 tecken, inom `max_chars`), körda genom `readPolicy` + `safenPreview` på *fulltexten* (`src/tools.ts:1228-1235`), i ett separat fält `recent_logs_after_status` tydligt märkt som obekräftade logghändelser.
  - Sortera `memory_orient` (`dashboard.active`) på `max(status.updated_at, latest_visible_log_at)` och visa där endast `logs_since_status: N` + `needs_attention: true` utan loggtext.

### 6. Databasens 3,4 GB (+57 MB/dag) är levande rader — tre av fyra gissningar är motbevisade och driftrisken är akut

- **Belägg:** Fable föreslår *"analys, sökögonblicksbilder, inbäddningar eller ostädad fil"* (`fable-granskning.md:114-116`). Koden och [MUNIN-454](https://tickets.gille.ai/gille/browse/MUNIN-454/) utesluter direkt tre av dem:
  1. **Inte ostädad fil/WAL:** `MUNIN-454` visar att nattliga `VACUUM INTO`-backuper på NAS redan är **~3 GB per fil** (`VACUUM INTO` packar om hela databasen utan freelist eller WAL).
  2. **Inte `query_snapshots`:** Rensas var 60:e sekund (`src/index.ts:79-86, 102`) med 5 min TTL och globalt byte-tak (`src/db.ts:4660-4680`).
  3. **Inte vanliga vektorer för ~15 000 poster:** `15 062 × 768 × 4 B ≈ 46 MB`.
  Kvar med hög multiplikator per anrop är: (a) **`redaction_log`** (365 dagars retention; *varje* `memory_orient` över `consumer`-transport skriver 49 rader via `getVisibleTrackedStatusAssessments` → `filterDerivedSources`, `src/tools.ts:2610-2628, 1368-1382`, och breda `memory_query` skriver ännu fler), (b) **`retrieval_events` / `retrieval_outcomes` / `tool_calls`** (90 dagars retention med JSON-vektorer per fråga, `src/db.ts:3632-3652`), samt (c) **`audit_log`** (saknar rensning i `runMaintenancePrune`, `src/index.ts:79-86`).
  Enligt `MUNIN-454` ligger dessutom denna 3,4 GB-databas på ett **88 % fullt SD-kort** där `/tmp` (4 GB tmpfs) inte längre rymmer `VACUUM INTO` (~4,1 GB). Vid +57 MB/dag blir lagring och backup-staging akuta innan en 30-dagarsgrind i Steg 1–2 hinner utvärderas.
- **Föreslagen ändring:** Gör `dbstat` per tabell på produktionsnoden + åtgärd av den växande tabellen och `MUNIN-454` till ett **hårt förkrav före Steg 1**, inte först före Steg 4.

### 7. Bakgrundskonsolideringen (`synthesis`) saknar dedikerad läsare i produktion men förorenar `memory_query`

- **Belägg:** `hypotes-v3.md:22, 39` och Steg 2 lägger arbete på att skriva om konsolideringsregeln och källbelägga synteser ([MUNIN-465](https://tickets.gille.ai/gille/browse/MUNIN-465/)). Men sedan produktionen gick över till `MUNIN_TOOL_PROFILE=core` och kompakt `memory_orient` den 14 november:
  - hoppar `memory_orient` (`detail = "compact"`) helt över `synthesis` (`src/tools.ts:8621-8622`),
  - är `memory_resume`, `memory_narrative` och `memory_handoff` avstängda i `core` (`src/surface.ts:24-33`).
  Det enda stället `synthesis` alls dyker upp i dag är som en vanlig state-post i `memory_query` — där den okontrollerade bakgrundsarbetaren (`strictManualPreview = false`, `src/consolidation.ts:891-897`) i `projects/munin-memory/synthesis` (läst 26 december) både upprepar v0.7.3 och har tappat bort driftsättningsloggarna från 8 och 11 december.
- **Föreslagen ändring:** Bygg **inte** `MUNIN-465` i Steg 2. Stäng av bakgrundskonsolideringen (`MUNIN_CONSOLIDATION_ENABLED=false`) och/eller exkludera `source:synthesis` ur standard-`memory_query` direkt. Ta upp `MUNIN-465` först om råa loggar + kort status visar sig otillräckliga.

### 8. Steg 2:s agentangivna "grund" skyddar inte mot injektion — medan serververifierat `client_id` redan finns gratis

- **Belägg:** I Steg 2 (`hypotes-v3.md:37, 77`) ska skribenten ange *"grunden: Magnus sa det, agenten såg det, agenten drog slutsatsen eller extern källa. Den uppgiften får sänka förtroendet men aldrig höja det."* Om basnivån vid utelämnat fält (eller vid `"Magnus sa det"`) är betrodd behöver en injicerad agent aldrig höja något — den utelämnar fältet eller anger `"Magnus sa det"` och behåller fullt basförtroende. Frivillig nedgradering finns redan genom taggarna `untrusted` och `source:external` (`src/tools.ts:1040`).
  Samtidigt finns det serververifierade klient-ID:t (`authInfo.clientId`: OAuth `client_id`, `bearer-dpa`, `legacy-bearer`, `principal:gemini`, `src/oauth.ts:604-722`) redan i HTTP-lagret (`src/index.ts:1033-1041`), men förs inte vidare till `AccessContext`.
- **Föreslagen ändring:** Stryk det agentangivna fältet "grund" (sparar även schema-tokens i `tools/list`). Spara i stället serververifierat `client_id` på skrivningar och utöka `tool_calls` med `(client_id, namespace)` — det ger exakt mått på både statusläsningar och läsning över ytor utan agentmedverkan.

## Ordningen: vad kan strykas och vad är minsta ingreppet?

**Kan strykas helt:**

1. **10 %-grinden på `opened_result`** och kravet *"utan läsningar på 60 dagar"* för vilande projekt.
2. **Det agentangivna fältet "grund" i Steg 2.**
3. **`MUNIN-465` (källbelagd konsolidering) i Steg 2** — stäng av bakgrundskonsolideringen i stället.
4. **Steg 4 (automatisk statusomskrivning + [MUNIN-441](https://tickets.gille.ai/gille/browse/MUNIN-441/) versionshistorik på alla state-skrivningar)** — river upp beslutet från 18 december, ökar DB-tillväxten och blir överflödigt när kodprojektens status hålls som korta pekare + loggsvans.
5. **Maskintelemetri i `entries`** (Öppen fråga 2): sluta skriva `maintenance/*`, `infrastructure/alerts`, `validation` och `experiments/hugin/cadence-log-*` (45 % av senaste dygnets loggar) till Munins FTS-/vektorminne.

**Minsta ingreppet som ger nästan hela värdet:**

1. **Drift och brusstopp (ingen ny produktkod):** Kör `dbstat` på produktionsnoden, åtgärda den växande tabellen + `MUNIN-454` backup-staging, sätt `MUNIN_CONSOLIDATION_ENABLED=false`, stoppa maskintelemetri till Munin och verifiera direkt om en molntråd når Munin med Macen i viloläge (förnya OAuth om inloggningen gått ut).
2. **Laga schemaförbudet + tunt nuläge för kodprojekt + tre små deterministiska serverändringar:**
   - Ta bort *"Only what the user stated"* i `memory_update_status` (`src/tools.ts:7415-7425`) och inför regeln att `projects/*/status` ska vara <1 KB pekare + icke-git-hinder.
   - Returnera behörighetsfiltrerat `logs_since_status` + 3–5 korta `safenPreview`-förhandsvisningar (`recent_logs_after_status`, utan taggfilter) vid `memory_read(namespace, "status")`.
   - Sortera `memory_orient` (`dashboard.active`) på `max(status.updated_at, latest_visible_log_at)`, markera `logs_since_status` på raden och visa projekt utan logg eller statusändring på 45–60 dagar som vilande.
   - Returnera `logs_since_status` i `memory_log`-svaret för spårade namnrymder och logga serververifierat `(client_id, namespace)` i `tool_calls`.
3. **Ett samlat prov:** Kör det trearmade återupptagningsprovet på 15 kodprojekt (dagens Munin vs Munin med loggsvans vs enbart repo + Plane) parallellt med granskningen av 50 stratifierade ägarbeslut (25 chatt/moln + 25 lokala kodsessioner) för att avgöra om Steg 3 (fångst av Magnus egna meddelanden) alls behövs.

## Vad jag inte kunde kontrollera

1. **Fysisk tabellfördelning i produktions-SQLite (`dbstat`) och råa rader i `retrieval_events`, `retrieval_outcomes`, `tool_calls` och `redaction_log`** — jag har endast MCP-åtkomst som `gemini`, inte direkt SQLite-åtkomst till produktionsfilen.
2. **De 49 maskerade statusarna i `clients/*`, `people/*` och `business/*`** — min MCP-inloggning (`gemini`, `transport_type: "consumer"`, `max_classification: "internal"`) får dem redigerade av Librarian, vilket bekräftade Fynd 2 men hindrade räkning av deras loggar efter status.
3. **Molntrådars direktanslutning och plugin-krokar när Macen är avstängd** — granskningen kördes lokalt på Macen.
4. **Lokala debattfiler utanför repot** (`agent-board/design-v2.md`) — kontrollerades indirekt via det fullständiga protokollet i `MUNIN-472`.

## Omdöme

**Ändra hypotesen.**

Kärninsikten i v3 håller: 14-dagarsklockan blandar ihop vilande projekt med eftersläpande statusar, och en deterministisk, modellfri koppling mellan status och nyare loggar bör gå före nya AI-lager, automatisk fångst och anslagstavla. Men fem saker måste ändras i v4 innan planen kan köras:

1. Ta bort schemaförbudet i `memory_update_status` (infört 14 november) som idag aktivt hindrar agenter från att uppdatera status.
2. Ta bort taggfiltret (*"beslut och milstolpar"*) i lässvans och skrivpåminnelse så att inte >50 % av verkliga projektloggar tappas, och säkra svansen med behörighetsfilter före räkning, `safenPreview`, fast teckenbudget samt uppdaterad sortering i `memory_orient`.
3. Red ut konflikten mellan ytnischen och Librarian-taket (`clients/*` och `people/*` är spärrade på alla `consumer`-ytor) och gör tunt nuläge (<1 KB pekare + icke-git-hinder + loggsvans) till huvudregel för kodprojekt.
4. Ersätt `opened_result`-grinden (10 %) med exakta `entries`/`audit_log`-mått och serverloggat `(client_id, namespace)` i `tool_calls`, samt renodla trearmsprovet till kodprojekt.
5. Gör `dbstat`-utredningen och `MUNIN-454` (3,4 GB på 88 % fullt SD-kort) till ett hårt förkrav före Steg 1, stäng av den obevakade bakgrundskonsolideringen och sluta mata in maskintelemetri i `entries`.
