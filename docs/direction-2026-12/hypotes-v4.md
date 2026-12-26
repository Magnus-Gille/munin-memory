# Hypotes: så bör Munin utvecklas

Version 4, 2026-12-26. Opus skrev version 1, Fable skrev om den till version 2, och Opus justerade den till version 3. Version 4 bygger på Astras granskning, kontrollerad mot kod och produktion. Inget är beslutat.

## Hypotesen i korthet

**Munin bör ha korta statusar som servern kompletterar med vad som loggats sedan dess. Det bör komma före automatisk fångst, fler AI-lager och en anslagstavla.** Agenter loggar flitigt, men i en del projekt följer statusen inte med. Nästa agent läser då ett gammalt nuläge utan att få veta vad som har hänt.

1. **Kort status.** För kodprojekt räcker en pekare till repo och Plane, plus hinder som inte syns där. Riktmärket är under 1 KB.
2. **Nyare loggar följer med.** När en agent läser statusen skickar servern med korta utdrag ur loggar som skrivits efter den.
3. **Vilande syns som vilande.** Projekt utan ny logg eller statusändring på 60 dagar räknas inte som aktiva.

Före allt detta ska databasens tillväxt förklaras. Munin förblir ett enda minne för alla Magnus agenter, och han läser det aldrig själv.

## Vad vi vet i dag

Siffrorna är avlästa i produktion den 26 december om inget annat anges.

| Mätt | Tolkning |
|---|---|
| Av åtta kontrollerade projekt med loggar i december har tre en status från samma dag som senaste loggen. Fem ligger efter. | Problemet finns, men inte överallt. |
| De tre som är i fas har statusar på 1,1 till 1,8 KB. De tre längsta, 6,3 till 8,7 KB, är alla från november. | Långa statusar verkar överges. Åtta projekt är för få för att bevisa det. |
| 21 av de 50 senaste projektloggarna saknar taggarna för beslut, milstolpe, hinder och rättelse. | Servern måste visa alla loggar i projektet, inte bara vissa taggar. |
| 45 av samma 50 loggar är skrivna med inloggningen `gemini`. | Flera leverantörers agenter skriver i samma minne. Hur ofta de läser varandras poster är inte mätt. |
| 85 av 93 aktiva statusar är äldre än 14 dagar. | Många är vilande projekt. Ålder ensam är fel mått. |
| Databasen är 3,4 GB och växte cirka 57 MB per dag i början av december ([MUNIN-454](https://tickets.gille.ai/gille/browse/MUNIN-454/)). Packade säkerhetskopior är cirka 3 GB. | Det är riktiga rader, inte tomrum i filen. Vilken tabell som växer är okänt. |

**Den största luckan är skadan.** Vi har inget belagt fall där en gammal status lett till fel arbete.

## Arkitekturen

**Status och logg hör ihop.** Loggen skrivs aldrig om, och statusen är nuläget. Servern kopplar ihop dem vid läsning och skrivning, utan AI-modell. Det bygger på [MUNIN-466](https://tickets.gille.ai/gille/browse/MUNIN-466/).

**Så hålls loggutdragen säkra och små:**

- Behörighet och känslighetsklass kontrolleras innan loggarna räknas. Annars kan antalet avslöja hemliga händelser.
- Svaret innehåller högst fem utdrag och 1 000 tecken, i ett eget fält märkt som obekräftade händelser. En förgiftad logg ska inte få samma tyngd som statusen.
- Översikten vid sessionsstart visar bara antalet. Den sorteras efter senaste aktivitet, så att projekt som ligger efter inte faller bort ur topp tio.

**Kunduppgifter når inte alla ytor, och det är avsiktligt.** Molntrådar, projektchatt och `gemini` får läsa projekt och beslut, men inte kunder, personer och affärer. De kräver en lokal session eller Macens anslutning. Munins kontinuitet mellan alla ytor gäller därför projekt och beslut.

**Ursprung avgörs av servern.** Den vet redan vilken klient som anropar, men sparar det inte på posten. Det bör den göra. Agenten ska inte själv ange om "Magnus sa det", eftersom en lurad agent kan ange fel eller utelämna det.

**Den automatiska sammanfattningen bör stängas av.** Det kompakta läget i produktion visar den inte vid sessionsstart, men den dyker upp i sökningar. Munins egen sammanfattning från 19 december upprepar en gammal version.

**Anslagstavlan hålls utanför minnet.** "Jag tar den här ticketen" är inaktuellt efter några timmar. En tavla kan köras i samma server med egna tabeller och kort livslängd. Den byggs bara om ett giltigt försök visar behovet. Claims-försöket hade 0 poster efter halva tiden, och inget arbete loggades i munin-memory under den, så det säger inget åt något håll.

## Produkten

- **Nischen är kontinuitet mellan ytor och leverantörer.** Inom en enda yta räcker ofta det inbyggda minnet. Hur ofta en agent har nytta av vad en annan skrev ska mätas.
- **Bygg inte mer för mänskliga läsare.** Roadmapens inspektionsyta och mänskligt godkända fångst saknar användare.
- **Frys de 17 verktyg som är avstängda i produktion.** Anropen från tiden före 14 november finns kvar till mitten av februari och visar vad som kan tas bort.
- **Pausa förslagsvis** hushållspiloten, femminutersinstallationen och apparatprofilerna.

## Plan

**Steg 0. Säkra driften och mät**

- Ta reda på vilken tabell som växer och lös säkerhetskopieringen. Minneskortet var till 88 % fullt enligt MUNIN-454, så inget nytt byggs före detta.
- Räkna aktiva projekt med loggar efter statusen, och statusuppdateringar per projektlogg före och efter 14 november.
- Kontrollera 50 av Magnus beslut: 25 från chatt och moln, 25 från lokala sessioner. Hur många saknas i Munin?
- Kontrollera att en molntråd når Munin när Macen är avstängd, och om krokar i en plugin körs där.

**Steg 1. Korta statusarna**

- Rätta verktygstexten som säger att pågående arbete bara får vara vad Magnus uttryckligen sagt. Verifierade fakta ska få skrivas, men inte agentens egna planer.
- Korta de tre längsta statusarna. Inget raderas utan att beslut och hinder först finns i en logg.
- Jämför efter 30 dagar hur ofta de uppdateras per logg, mot samma projekt före.

**Steg 2. Prova loggutdragen innan de driftsätts**

- Skriv 15 frågor om att återuppta kodprojekt innan någon har läst de nyare loggarna.
- Besvara dem på tre sätt: dagens Munin, Munin med loggutdrag från en lokal testversion, och bara repo plus Plane.
- En annan modell granskar facit. Magnus behöver inte göra något.

| Utfall | Då gör vi |
|---|---|
| Loggutdragen ger minst fyra fler rätt av 15 än dagens Munin. | Driftsätter dem, sorteringen och en påminnelse när agenter loggar. |
| Repo plus Plane ger minst lika många rätt som loggutdragen. | Låter kodprojektens status bli en ren pekare och bygger inte utdragen. |
| Skillnaden är mindre än så. | Nöjer oss med korta statusar och märkningen som vilande. |

**Steg 3. Automatisk fångst, om den behövs**

- Om minst 15 av de 50 besluten saknas går det här steget före steg 2. Ett beslut som aldrig sparats kan ingen status eller logg återskapa.
- Med 50 beslut är osäkerheten stor. Hamnar utfallet mellan 9 och 21 kontrolleras 50 till.
- Börja med Magnus egna meddelanden, inte hela sessioner. Fångat innehåll blir logg, aldrig status, och servern väljer namespace.
- Det omprövar beslutet från 18 december om att inte lagra sessionsutskrifter, så det kräver Magnus ja.

## Vad som har strukits sedan version 3

- **Gränsen på 10 % av läsningarna.** Dagens statistik missar många läsningar, så den kunde aldrig ge ett säkert nej.
- **Agentens egen uppgift om grund.** Den skyddar inte mot förgiftad text.
- **Källbelagda sammanfattningar** ([MUNIN-465](https://tickets.gille.ai/gille/browse/MUNIN-465/)). De har nästan inga läsare i dag.
- **Automatisk omskrivning av status.** Den behövs knappast om statusen är kort och loggarna följer med.
- **"Tunt Munin" som separat alternativ.** Det är nu huvudspåret för kodprojekt, men beslut med skäl stannar i Munin.

## Där version 4 inte följer Astra

- **Verktygstexten är inte huvudorsaken.** Astra menar att den sedan 14 november hindrar agenter från att uppdatera status. Men tre projekt uppdaterades den 26 december med samma text, och en av de två statusar Astra pekar på slutade uppdateras över åtta timmar innan den texten skrevs. Texten bör ändå rättas.
- **Orsaken till tillväxten är inte klarlagd.** Astra misstänker bland annat loggen över dolda poster. En sessionsstart skriver 49 rader där, vilket ensamt inte räcker till 57 MB per dag om inte antalet anrop är mycket stort.
- **Maskinrapporterna stoppas inte direkt.** Först kontrolleras om någon agent eller tjänst läser dem.

## Öppna frågor

1. Är Munin i första hand Magnus eget verktyg eller en publik produkt för andra? Det avgör om pauserna ovan är rätt.
2. Är det rätt att kunduppgifter inte går att nå från molntrådar och projektchatt? Förslaget är att behålla spärren.
3. Vilken modell får läsa samtal som innehåller kunduppgifter, om fångst blir aktuell?
