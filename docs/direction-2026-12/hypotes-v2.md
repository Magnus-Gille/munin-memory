# Hypotes v2: så bör Munin utvecklas

> Ersatt av [version 3](hypotes-v3.md). Sparad som underlag. Privata projektnamn är borttagna.

2026-12-26 · v1 av Claude Opus 5.6, omarbetad av Claude Fable 5.2 · Underlag för Astra. Inget är beslutat. Skälen till ändringarna står i `fable-granskning.md`.

Märkning: **[M]** mätt, **[H]** härlett, **[A]** antaget.

## 1. Hypotesen

Munin har inget allmänt färskhetsproblem. Det har ett dubbelskrivningsproblem. Samma faktum ska föras in två gånger: som logg och genom att skriva om en status. Loggen blir skriven. Statusen halkar efter i en del aktiva projekt, och vilande projekt byter aldrig livscykel.

Därför bör Munin göra tre små saker innan något större byggs:

1. visa varje status tillsammans med det som loggats efter den,
2. påminna agenten när den loggar, eftersom den då har faktumet framför sig,
3. sluta lagra nuläge som redan finns i git och Plane.

Produkten är ett gemensamt minne för ägarens agenter på olika ytor. Ägaren läser det aldrig.

## 2. Belägg

| Iakttagelse | Vad den talar för |
|---|---|
| **[M]** 85 av 93 aktiva statusar är äldre än 14 dagar. I ett handplockat urval om 11 har 6 inga loggar efter statusen och 5 har 2–28. | Ungefär hälften är vilande projekt, inte fel uppgifter. Ålder är fel mått. |
| **[M]** Tre av de fem mest aktiva projekten har status från i dag eller i går. Ett projekt räknas som färskt men har minst 8 loggar efter statusen. | Dubbelskrivningen fungerar ofta. Åldersregeln missar åt båda håll. |
| **[M]** `munin-memory` och ett infrastrukturprojekt har halkat efter. Deras statusar är 6 256 och 8 733 tecken. De färska är 1 259–2 059. | **[H]** Långa statusar skrivs inte om. Fem poster är för få för säkerhet. |
| **[M]** `memory_read` svarar redan `stale: true`. Statusen för `munin-memory` har ändå stått orörd i sex veckor. | En flagga räcker inte. Om loggarna i svaret räcker är oprövat. |
| **[M]** Driftsättningen 11 december angav föregående version i enlighet med loggen 8 december, trots gammal status. | **[H]** Agenter klarar sig på logg och repo. Skadan av gammal status är omätt. |
| **[M]** Ursprung finns redan: `owner`, `gemini` och `consolidation-worker` skriver. 24 av de 50 senaste loggarna kommer från `gemini`. | Skrivning sker över inloggningar. Läsning över inloggningar är omätt. |
| **[M]** Produktionen visar 8 av 25 verktyg sedan 14 november, för att spara tokens. | Säger inget om behov. Anropen finns i `tool_calls` till mitten av februari. |
| **[M]** Databasen växer cirka 57 MB per dag, med cirka 33 loggar per dag. | **[H]** Tillväxten är inte minnesinnehåll. Orsaken är okänd. |
| **[M]** Claims: 0 poster efter 7 dagar. Regeln syns bara i ett repo där inget arbete loggats sedan dess. | Försöket är ogiltigt, inte negativt. |

## 3. Minsta ändringen

v1:s tre lager finns redan: loggar, status och märkta synteser. Detta behöver ändras.

**Status med loggsvans.** När en status läses räknar servern loggarna efter den och skickar med de nyaste besluten och milstolparna. Ingen modell används, så det gäller även kunder. Måttet ersätter 14-dagarsregeln (MUNIN-466 steg 1).

**Påminnelse vid skrivning.** När en agent loggar ett beslut eller en milstolpe svarar servern hur långt efter statusen ligger.

**Vilande i stället för gammal.** En status utan loggar och utan läsningar på 60 dagar visas som vilande. Posten skrivs inte om.

**Ursprung.** Servern sparar vilken inloggning som skrev och läste. Session kan servern inte verifiera och räknas som påstående. Skribenten får ange ett fält, grund: ägaren sa det, observerat, slutsats eller extern källa. Det kan bara sänka förtroendet.

**Omskriven regel.** Konsolideringen kallar i dag statusen "human-maintained". Det stämmer inte och ger agentskriven text mänsklig auktoritet. Syntesen av `munin-memory` upprepar därför den gamla versionen. Skyddet ska stå kvar med rätt skäl: en syntes utan källor får inte ersätta en uppgift med källor.

**Samordning.** Svar på ägarens fråga: en anslagstavla för agenter hör inte hemma i minnet. Den kan bo i samma server men med egna tabeller, kort livslängd och utan sökning eller konsolidering. Den byggs först när ett giltigt försök visat behov.

## 4. Starkaste alternativet: tunt Munin

Kodprojekt har redan nuläget i git och Plane. Munin håller då bara det som saknar annan källa: kunder, personer, beslut med skäl och preferenser. Status för kodprojekt blir en pekare plus loggsvansen.

Det tar bort dubbelskrivningen i stället för att upptäcka den. Mot det talar att molntrådar och chattar inte alltid har repot. Provet i steg 1 avgör.

## 5. Produkten

- **Nisch [A]:** kontinuitet över ytor: projektchatt, molntråd, lokal session, annan leverantör.
- **Verktygsytan:** mät anropen före 14 november och de nekade anropen efter. Besluta sedan.
- **Stryk:** inspektionsyta och mänskligt godkänd fångst, som saknar användare. ADR 0001 kräver ägarens godkännande av taxonomi och ändras av samma skäl.
- **Pausa (förslag):** hushållspilot, femminutersinstallation, apparatprofiler.

## 6. Plan med grindar

**Steg 0: mät utan ny kod, en vecka.**
- En SQL-körning: vilka statusar ligger efter loggarna, och vilka av dem har lästs senaste 30 dagarna.
- Vad växer i databasen.
- Verktygsanvändning ur `tool_calls`.
- Når en molntråd Munin när Macen är avstängd? Kör en plugin-krok i molntråd?
- Gör om claims-försöket i de repon där arbetet sker.

Grind **[A]**: om färre än 10 % av statusläsningarna träffar en status som ligger efter, räcker påminnelsen och vilande-märkningen. Resten av steg 1 utgår.

**Steg 1: loggsvans, påminnelse, vilande.**
Parat prov på upp till 20 statusar som ligger efter: en fråga per status, tre armar (i dag, med loggsvans, utan Munin men med repo och Plane), tre körningar, två modeller. En agent bygger facit, en annan modell granskar det. Ägaren gör inget.

Grind **[A]**: minst sex frågor fler blir rätt med loggsvans än utan, och minst hälften av de lästa statusarna uppdateras inom 30 dagar.

**Steg 2: ursprung och omskriven regel.** Ger måttet på läsning över inloggningar efter 30 dagar.

**Steg 3: automatisk statusvård, bara om agenterna ser svansen men inte uppdaterar.** Kräver källbelagd syntes (MUNIN-465), versionshistorik (MUNIN-441), känd databastillväxt och lokal modell för sekretessmärkt innehåll. Detta omprövar beslutet 18 december (ingen automatisk omskrivning av status) och kräver ägarens ja.

**Steg 4: fångst, bara om minst 30 % av 50 ägarbeslut saknas i Munin [A].** Fångar bara ägarens egna meddelanden, ordagrant. Servern märker posterna, visar dem alltid som opålitliga och väljer namnrymd. De räknas inte som underlag för automatisk statusvård. Även detta omprövar beslutet 18 december (ingen lagring av utskrifter).

Till dess skriver agenten loggen själv enligt konvention. Det fungerar i dag på alla ytor där Munin nås. Krokar fungerar säkert bara lokalt.

## 7. Vad som skulle visa att hypotesen är fel

| Utfall | Slutsats |
|---|---|
| Få läsningar träffar en status som ligger efter. | Problemet är kosmetiskt. Gör bara det billiga. |
| Armen utan Munin svarar lika bra om kodprojekt. | Tunt Munin vinner. Krymp status till pekare. |
| Svaren blir rätt med loggsvans men statusarna uppdateras inte. | Påminnelser räcker inte. Gå till steg 3 eller härled status helt. |
| Under 10 % av läsningarna gäller poster skrivna av en annan inloggning **[A]**. | Nischen är svag. Överväg att krympa Munin. |

## 8. Öppna frågor

1. Ska Munin vara en publik produkt eller i första hand ägarens verktyg?
2. Ska maskinrapporter (underhåll, larm, validering) ligga kvar i minnet? De är ungefär hälften av de senaste loggarna.
