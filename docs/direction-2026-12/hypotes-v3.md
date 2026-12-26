# Hypotes: så bör Munin utvecklas

> Ersatt av [version 4](hypotes-v4.md), som bygger på Astras granskning.

Version 3, 2026-12-26. Version 1 skrevs av Opus, Fable granskade och skrev om den, och Opus kontrollerade och justerade resultatet. Inget är beslutat.

## Hypotesen i korthet

**Munin bör göra nuläget självrättande innan det får automatisk fångst, fler lager eller en anslagstavla.** Agenter loggar vad de gör, men ska dessutom skriva om projektets status för hand. Det andra steget glöms bort i en del projekt, och då läser nästa agent ett gammalt nuläge utan att få veta vad som hänt sedan dess.

Tre små ändringar prövas först:

1. När en agent läser en status skickar servern med de beslut och milstolpar som loggats efter den.
2. När en agent loggar något viktigt svarar servern att statusen ligger efter.
3. Projekt som ingen rör visas som vilande i stället för aktiva.

Munin förblir ett enda minne, gemensamt för alla Magnus agenter. Han läser det aldrig själv.

## Vad vi vet i dag

Siffrorna är avlästa i produktion den 26 december om inget annat anges.

| Mätt | Tolkning |
|---|---|
| 85 av 93 aktiva statusar är äldre än 14 dagar. Av 11 handplockade har 6 inga loggar efter statusen, medan 5 har mellan 2 och 28. | Många är vilande projekt, inte felaktiga uppgifter. Ålder är fel mått. |
| Munins egen status är från 14 november och anger v0.7.3 i produktion. Sedan dess finns 12 loggar, bland annat om två driftsättningar. | Loggen skrevs men statusen följde inte med. |
| Den automatiska sammanfattningen från 19 december upprepar v0.7.3. | Konsolideringen för gamla uppgifter vidare, eftersom den ska behandla statusen som sanning. |
| `memory_read` markerar redan gamla statusar med `stale: true`. | En flagga räcker inte. Om själva loggarna i svaret räcker är oprövat. |
| Ungefär hälften av de 50 senaste loggarna är skrivna med inloggningen `gemini`. Nästan alla andra är maskinrapporter. | Flera agenter skriver. Om de läser varandras poster är inte mätt. |
| Databasen växte cirka 57 MB per dag i början av december ([MUNIN-454](https://tickets.gille.ai/gille/browse/MUNIN-454/)). Det skrivs cirka 33 loggar per dag. | Tillväxten är knappast minnesinnehåll. Orsaken är okänd. |
| Claims-försöket har 0 poster efter 7 av 14 dagar. Inget arbete har loggats i munin-memory sedan det startade. | Försöket har inte prövat behovet. Utfallet den 2 januari säger därför inget om en anslagstavla. |

**Den största luckan är skadan.** Vi har inget belagt fall där en gammal status lett till fel arbete. Vid driftsättningen 11 december angavs rätt föregående version trots den gamla statusen. Därför börjar planen med att mäta.

## Arkitekturen

**Status och logg hör ihop.** Dagens uppdelning behålls: loggen skrivs aldrig om, och statusen är nuläget. Det nya är att servern kopplar ihop dem vid läsning och skrivning. Ingen AI-modell behövs, så det fungerar även för kunduppgifter. Det bygger på [MUNIN-466](https://tickets.gille.ai/gille/browse/MUNIN-466/).

**Ursprung.** Servern vet redan vilken principal som skrev. Den bör också spara vilken klient som skrev och läste. Agenten får ange grunden: Magnus sa det, agenten såg det, agenten drog slutsatsen eller extern källa. Den uppgiften får sänka förtroendet men aldrig höja det. Annars kan en förgiftad webbsida utge sig för att vara Magnus.

**Sammanfattningar ska ha källor.** Konsolideringen får i dag veta att statusen är "maintained by the human user", fast agenter skriver den. Den texten bör ändras, och varje påstående bör peka på en logg ([MUNIN-465](https://tickets.gille.ai/gille/browse/MUNIN-465/)).

**Anslagstavlan hålls utanför minnet.** "Jag tar den här ticketen" är inaktuellt efter några timmar. En tavla kan köras i samma server men med egna tabeller, kort livslängd och ingen koppling till sökning eller sammanfattningar. Den byggs bara om ett giltigt försök visar behovet.

## Det starkaste alternativet: ett tunt Munin

Kodprojekt har redan sitt nuläge i git och Plane. Munin skulle då bara hålla det som saknar annan källa: kunder, personer, beslut med skäl och preferenser. Status för ett kodprojekt blir en kort pekare.

Det tar bort dubbelarbetet i stället för att upptäcka det. Mot det talar att en chatt eller molntråd inte alltid når rätt repo. Alternativet prövas därför i samma prov som huvudspåret.

## Produkten

- **Nischen är kontinuitet mellan ytor:** projektchatt, molntråd, lokal session och agenter från andra leverantörer. Inom en enda yta räcker ofta det inbyggda minnet. Det är ett antagande som ska mätas.
- **Bygg inte mer för mänskliga läsare.** Roadmapens inspektionsyta och mänskligt godkända fångst saknar användare.
- **Frys de 17 verktyg som är avstängda i produktion.** Anropen från tiden före 14 november finns kvar till mitten av februari. Använd dem för att avgöra vad som kan tas bort.
- **Pausa förslagsvis** hushållspiloten, femminutersinstallationen och apparatprofilerna.

## Plan med grindar

Gränsvärdena är antaganden, satta i förväg så att utfallet inte kan tolkas i efterhand.

**Steg 0. Mät utan att bygga**
- Hur ofta öppnas en status som ligger efter sina loggar? Nuvarande statistik missar en del läsningar, så svaret blir en undre gräns.
- Vad är det som växer i databasen?
- Når molntrådar Munin utan Macen, och körs krokar i en plugin där? I dag har molnanslutningens inloggning gått ut, så den här tråden nådde Munin via Macen.
- Hur många av Magnus 50 senaste beslut i samtal med agenter saknas i Munin?

*Grind: om färre än 10 % av läsningarna träffar en status som ligger efter, görs bara påminnelsen och märkningen som vilande.*

**Steg 1. Gör nuläget självrättande**
- Bygg de tre ändringarna.
- Prova på upp till 20 statusar som ligger efter, med samma fråga på tre sätt: som i dag, med nyare loggar, och utan Munin men med repo och Plane.
- En agent tar fram facit och en annan modell granskar det. Magnus behöver inte göra något.

*Grind: minst sex fler rätta svar netto än i dag, och tydligt fler uppdaterade statusar än under de 30 dagarna före.*

**Steg 2. Ursprung och källor**
- Spara klient, inför grund och källbelägg sammanfattningarna.
- Mät efter 30 dagar hur ofta en agent läser något som en annan klient skrev.

**Steg 3. Automatisk fångst, om den behövs**
- Görs bara om minst 30 % av de 50 besluten saknas.
- Börja med Magnus egna meddelanden, inte hela sessioner. Verktygssvar kan innehålla förgiftad text och kunduppgifter.
- Servern väljer namespace. Fångat innehåll blir logg, aldrig status.

**Steg 4. Automatiskt uppdaterad status, om påminnelser inte räcker**
- Kräver källbelagda sammanfattningar, versionshistorik ([MUNIN-441](https://tickets.gille.ai/gille/browse/MUNIN-441/)) och en förklaring till databasens tillväxt.

Steg 3 och 4 omprövar beslut som loggades den 18 december: ingen lagring av sessionsutskrifter och ingen automatisk omskrivning av status. De kräver därför Magnus ja.

## Vad som skulle visa att hypotesen är fel

| Utfall | Då gör vi i stället |
|---|---|
| Få läsningar träffar en status som ligger efter. | Bara de billiga ändringarna. Problemet är kosmetiskt. |
| Agenter svarar lika bra utan Munin i kodprojekt. | Går över till ett tunt Munin. |
| En stor del av Magnus beslut saknas, men statusfelen är få. | Flyttar automatisk fångst först. |
| Svaren blir rätt men statusarna uppdateras ändå inte. | Går till steg 4, eller härleder status helt ur loggen. |
| Under 10 % av läsningarna gäller något en annan klient skrev. | Överväger att krympa Munin. Nischen är svag. |

## Öppna frågor

1. Är Munin i första hand Magnus eget verktyg eller en publik produkt för andra? Det avgör om pauserna ovan är rätt.
2. Ska maskinrapporter om underhåll, larm och validering ligga i samma minne? De är nästan hälften av de senaste loggarna.
3. Vilken modell får läsa samtal som innehåller kunduppgifter, om fångst blir aktuell?
