# Fables granskning av hypotes v1

> Namn på kunder och privata projekt är borttagna i den här publika kopian.

2026-12-26 · Claude Fable 5.2 · Underlag: repot `munin-memory` (läst, inget ändrat), ärendena MUNIN-342, 441, 454, 465, 466, 467, 471, 472, `agent-board/design-v2.md` och drygt 20 läsningar i produktion via Macens anslutning i dag. Inget har skrivits till Munin, Plane eller git.

Fynden står i viktighetsordning. Varje fynd anger belägg och vad jag ändrade i v2.

## Sakfel i v1

**A. "Alla vanliga skrivningar har `principal_id: owner`" stämmer inte.**
- Belägg: En projektstatus har `principal_id: gemini, owner_principal_id: owner` och en annan har `gemini/gemini`. `projects/munin-memory` synthesis har `consolidation-worker`. Av de 50 senaste loggarna (23–26 december) är 24 skrivna av principalen `gemini`.
- Varför v1 missade det: i kompakt läge tar servern bort ursprung som bara upprepar den som frågar (`src/surface.ts:84-99`, `isSelfProvenance`). Den som frågar som `owner` ser då inget ursprung på egna poster och drar slutsatsen att allt är `owner`.
- Förbehåll: etiketten `gemini` säger inte säkert vilken modell som skrev. En av dess loggar beskriver en "oberoende granskning av Gemini", vilket tyder på att skribenten är en annan agent. En principal är en inloggning, inte en modell.
- Ändrat: ursprungssteget i v2 börjar från det som finns. Det som saknas är vilken inloggning (OAuth-klient eller token) som skrev, inte principal.

**B. "Session" kan inte verifieras av servern.**
- Belägg: `/mcp` är tillståndslöst och `mcp-session-id` väljs av klienten (`src/index.ts:534-540`). Koden säger själv "Caller-chosen MCP session IDs are never accepted" (`src/index.ts:636-639`). Det enda serverutfärdade är körhandtaget i `resolveReviewRun` (`src/index.ts:640`).
- Ändrat: v2 räknar session som påstådd uppgift. Verifierat är principal, inloggning och tid.

**C. "17 verktyg används inte" är en inställning, inte ett mått på användning.**
- Belägg: `MUNIN_TOOL_PROFILE=core` valdes för att spara tokens (statusen anger −50 % och −38 % indata-tokens). Samma status säger att agenternas instruktioner använder `memory_status` och `memory_resume` som reserv och får `tool_not_enabled`. `AGENTS.md` säger fortfarande åt agenter att falla tillbaka på just de två.
- "Ta bort om inget behov dyker upp på 60 dagar" kan inte utfalla, eftersom verktygen inte går att anropa. Det som går att mäta finns redan: nekade anrop loggas i `tool_calls` (`src/tools.ts:8491-8498`), och anropen före 14 november finns kvar i 90 dagar (`src/index.ts:61-63`, `src/db.ts:4125-4127`). Fönstret krymper en dag per dag och är borta i mitten av februari.
- Ändrat: v2 mäter verklig användning ur `tool_calls` först och beslutar sedan.

**D. 53 % rätta svar (MUNIN-342) gäller ett benchmark, inte produktionen.**
- Belägg: ärendet mäter LongMemEval-S, där varje post är en hel chattsession på cirka 3 300 tokens och budgeten är 8 192. Förlusten uppstår när resultat packas, och ärendet säger själv att det är okänt hur väl det liknar verklig användning.
- Ändrat: raden står kvar i v2 som svagt stöd, märkt som benchmark.

## Fynd om hypotesens kärna

**1. "85 av 93 är gamla" mäter mest vilande projekt, inte fel nuläge.**
- Belägg, egen stickprovskontroll i dag: jag räknade loggar skrivna efter statusen i 11 av de flaggade namnrymderna. Sex har noll loggar efter statusen. Fem har loggar efter (12 för `munin-memory`, 28 för en kund och 7, 2 och 2 för tre andra projekt). Urvalet är handplockat ur de 50 äldsta och är inte slumpmässigt.
- De projekt som faktiskt är igång sköts bättre än siffran antyder. Av de fem mest aktiva de senaste dagarna har tre en status från i dag eller i går. Där skriver samma agent logg och status inom samma minut.
- Åldersregeln missar också åt andra hållet. Ett aktivt projekt har en status från 20 december och räknas som färsk, men minst åtta loggar har skrivits efter den.
- Slutsats: ungefär hälften av de "gamla" är vilande projekt som aldrig bytt livscykel. Det är ett städproblem. Det verkliga felet, status som ligger efter loggarna, är mindre och finns i andra poster än åldersregeln pekar ut.
- Ändrat: v2 byter huvudtes och ersätter åldersmåttet med "loggar efter status".

**2. Rotorsaken är dubbelskrivning, inte bristande färskhet.**
- Samma faktum ska föras in två gånger: som logg (billigt, bara tillägg) och genom att skriva om en status. De två statusar som halkat efter i aktiva projekt är de långa: `munin-memory` 6 256 tecken och ett infrastrukturprojekt 8 733 tecken. De tre färska är 1 259–2 059 tecken. Konventionen säger under 2 KB (MUNIN-467). Fem poster är för få för en slutsats, så detta står som härlett i v2.
- Inget tyder på att den gamla statusen stoppat arbetet. Driftsättningen 11 december angav rätt föregående version (`a41e7b3`) trots att statusen sa v0.7.3. Agenten läste loggen eller `.deployed-commit`. v1 medger att skadan är omätt, men bygger ändå fyra steg på den.
- Ändrat: v2 lägger till en påminnelse i skrivögonblicket. När en agent loggar ett beslut eller en milstolpe har den faktumet i sitt sammanhang, och det är då statusen är billigast att rätta. v1 lade hela rättelsen på nästa läsare.

**3. Signalen vid läsning finns redan, och den har inte räckt.**
- Belägg: `memory_read` svarar redan `stale: true` på gamla statusar (`src/tools.ts:11542`), och jag fick flaggan i dag på `projects/munin-memory`. Statusen har ändå stått orörd i sex veckor.
- Det gör v1:s fjärde falsifieringsrad till ett troligt utfall snarare än ett kantfall. En flagga är dock inte samma sak som att få själva loggarna i svaret, så MUNIN-466 steg 1 är fortfarande värt att prova.
- Ändrat: grinden i v2 mäter om statusen faktiskt blir uppdaterad, inte bara om svaret blir rätt.

**4. Trelagersmodellen är det Munin redan har.**
- Belägg: loggar är tilläggsposter och status är nuläge (`docs/vision.md:46-47`). Synteser är härledda, märkta med den reserverade taggen `source:synthesis` (`src/internal/retrieval-shared.ts:473`), har åldersflagga och räknar inarbetade loggar (`src/tools.ts:11546-11552`). ADR 0001 använder dessutom redan "tre lager" för något annat (fysik, taxonomi, röst).
- Det nya i v1 är fyra saker: loggsvans vid läsning (MUNIN-466 steg 1), ursprung, källbelagd syntes (MUNIN-465) och en omskriven regel. De behöver ingen ny modell.
- Ändrat: v2 stryker lagerspråket och beskriver de konkreta ändringarna.

**5. Mätningarna i v1 kan inte bära sina grindar.**
- 30 frågor med ja/nej-utfall ger en osäkerhet på ungefär ±18 procentenheter. Om sex av 30 svar bygger på gammal uppgift är "halvering" till tre inte skilt från slump.
- Facit ur git och Plane täcker just de fakta som enligt MUNIN-467 inte borde ligga i Munin. Kundfakta, där Munin är enda källan, får inget facit.
- "20 sessioner, 20 %" saknar nämnare. Tjugo sessioner kan innehålla femton beslut, och då är gränsen tre beslut. Vad som är ett "beslut" är dessutom en bedömning.
- Ändrat: v2 börjar med en gratis mätning i SQL som redan stöds av tabellerna (`retrieval_outcomes` har `opened_result`, `src/migrations.ts:194-204`): vilka statusar ligger efter loggarna, och vilka av dem har faktiskt lästs. Efter det ett parat prov på just de posterna, med samma frågor med och utan ändringen. Fångstgapet räknas i ägarens egna beslut, minst 50 stycken, där avsändaren går att fastställa.

**6. Automatisk fångst är den största injektionsrisken, och v1 behandlar den för lätt.**
- En sessionsutskrift innehåller verktygssvar: webbsidor, mejl, filer. Skrivs den in som händelser, och servern sedan skickar med "de viktigaste nyare händelserna" på varje statusläsning, får förgiftad text en plats intill den uppgift agenter litar mest på.
- Dagens skydd bygger på att skribenten själv märker posten `untrusted` eller `source:external`, eller att mönstersökningen slår till (`src/tools.ts:1028-1040`). Dokumentet om gränsen säger rakt ut att inget i svaret hindrar en modell från att lyda citerad text (`docs/untrusted-content-boundary.md:67-71`).
- Konsolideringen säger dessutom till modellen att statusen är "human-maintained — DO NOT contradict" (`src/consolidation.ts:1426-1428`). Enligt ägaren skrivs ingen status av en människa. En agent som läst en förgiftad sida kan alltså skriva en status som sedan presenteras som mänsklig sanning.
- Ändrat: fångade poster får en reserverad servertagg och visas alltid i det opålitliga höljet. Fångsten smalnas till ägarens egna meddelanden. Påstått ursprung krymps till ett fält som bara kan sänka förtroendet.

**7. Två förslag i v1 river upp beslut från 18 december utan att säga det.**
- Belägg: loggen i `projects/munin-memory` 2026-12-18 säger "Decided not to pursue a wiki build, transcript storage, auto-injection or letting consolidation rewrite status". v1 steg 3 (automatisk fångst) och steg 4 (process som uppdaterar statusar) går emot det. Roadmapen har samma sak som icke-mål (`docs/roadmap.md:227`, "automatic server-side truth ... mutation").
- Ändrat: v2 märker stegen som omprövningar som kräver nytt beslut.

**8. Modellsteg når inte kundnamnrymderna.**
- Belägg: konsolideringen får bara läsa `internal` (`src/consolidation.ts:147-150`). Loggarna för en granskad kund är `client-confidential`. Kunder är också det område där Munin är enda källan.
- Ändrat: v2 håller steg 1 helt utan modell, så att det gäller även kunder, och kräver lokal modell för allt som läser sekretessmärkt innehåll.

**9. Claims-försöket är ogiltigt, inte negativt.**
- Belägg: regeln finns bara i `munin-memory/AGENTS.md`, och ärendets kommentar noterar att kompakt `memory_orient` visar en hårdkodad snabbreferens som inte nämner den. Senaste loggen i `projects/munin-memory` är från 19 december, alltså inget arbete i det enda repo där regeln syns. Arbetet de dagarna skedde i tre andra projekt.
- Ändrat: v2 säger att utfallet 2 januari inte ska tolkas. Försöket görs om där arbetet sker.

**10. Databasens tillväxt är inte minnesinnehåll, och den ska stoppa allt som lägger till rader.**
- Belägg: 254 loggar skrevs 19–26 december, cirka 33 per dag. Vid 57 MB per dag vore det 1,7 MB per logg. Tillväxten ligger alltså i något annat: analys, sökögonblicksbilder, inbäddningar eller ostädad fil. Jag har inte mätt vad.
- Av de 50 senaste loggarna är ungefär hälften maskinrapporter (`maintenance/*`, `infrastructure/alerts`, `validation`, `experiments/hugin/cadence-log-*`). De indexeras och bäddas in som minne.
- Ändrat: MUNIN-441 (version av varje ändring) flyttas ut ur steg 1. Den behövs först när något får skriva om status automatiskt, och den ska vänta på tillväxtutredningen.

## Starkaste alternativet som v1 inte prövade

**Tunt Munin.** För kodprojekt finns nuläget redan i git, Plane och `.deployed-commit`. Munin skulle sluta hålla nuläge för dem och bara hålla det som saknar annan källa: kunder, personer, beslut med skäl och ägarens preferenser. Statusen blir då en kort pekare plus serverns svans av senaste loggar.

- För: det tar bort dubbelskrivningen i stället för att upptäcka den. Det följer `docs/vision.md:92` ("not a replacement for local project files or git history") och MUNIN-467. Det minskar ytan mest.
- Emot: molntrådar och chattar har inte alltid repot. Ägaren arbetar över flera ytor, och det är där Munin gör nytta. Ingen har mätt hur bra en agent klarar sig med bara repo och Plane.
- Min bedömning: det ska inte vinna obesett, men det ska prövas i samma prov som huvudspåret. v2 lägger till en tredje arm, "utan Munin, med repo och Plane", på frågor om kodprojekt. Klarar den armen sig lika bra ska status för kodprojekt krympas till pekare.

## Sådant jag inte håller med om men lämnar öppet

- **Nischen "över leverantörsgränser".** Jag tror att nyttan snarare är över ytor (molntråd, projektchatt, lokal session, annan leverantör). v1:s falsifiering "nästan all läsning sker inom samma leverantör" skulle döma ut Munin även om det bär kontinuiteten mellan en molntråd och en lokal session. Jag har ändrat måttet till läsning över inloggningar men inte kunnat mäta det.
- **Pausa hushållspilot och apparatprofiler.** Rimligt, men det är ägarens produktbeslut och hänger på öppna frågan om Munin ska vara en publik produkt. Jag har behållit det som förslag.
- **Tröskelvärdena i v2** (10 %, 30 %, sex par) är mina antaganden. De är satta i förväg så att utfallet inte kan tolkas i efterhand, men de har ingen empirisk grund.
- **Varför molntrådarna loggade men inte uppdaterade statusen** i `munin-memory` vet jag inte. Statusens längd är min bästa gissning. Det går att avgöra först när inloggningen sparas på varje skrivning.
- **Maskinrapporterna i minnet.** Jag tror att de borde ut ur sök och inbäddning, men jag har inte mätt att de stör.

## Iakttagelser att föra vidare

- I den här molntråden nås Munin bara genom ägarens Mac (`remote-devices`). Om det gäller alla molntrådar har de inget minne när Macen är avstängd. Det avgör fångstfrågan mer än krokarna gör och bör kontrolleras först.
- `attention` flaggar en namnrymd som slutar på `/status`. Det ser ut som en felskriven post (nyckeln hamnade i namnrymden).
- Två projekt har statusar vars giltighetstid gått ut. De döljs i vanlig sökning.
