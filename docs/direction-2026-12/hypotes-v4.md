# Hypotes: så bör Munin utvecklas

> Uppdatering 2026-12-28: loggutdragen (punkt 2 nedan) är testade och byggs inte. Se
> [resultatet av testet](resumption-test.md).

Version 4, 2026-12-26. Opus skrev version 1, Fable skrev om den till version 2, och Opus justerade den till version 3. Version 4 bygger på Astras granskning, kontrollerad mot kod och produktion, och är uppdaterad med resultaten av steg 0. Inget är beslutat.

## Hypotesen i korthet

**Munin bör ha korta statusar som servern kompletterar med vad som loggats sedan dess. Det bör komma före automatisk fångst, fler AI-lager och en anslagstavla.** Agenter loggar flitigt, men i en del projekt följer statusen inte med. Nästa agent läser då ett gammalt nuläge utan att få veta vad som har hänt.

1. **Kort status.** För kodprojekt räcker en pekare till repo och Plane, plus hinder som inte syns där. Riktmärket är under 1 KB.
2. **Nyare loggar följer med.** När en agent läser statusen skickar servern med korta utdrag ur loggar som skrivits efter den.
3. **Vilande syns som vilande.** Projekt utan ny logg eller statusändring på 60 dagar räknas inte som aktiva.

Steg 0 är gjort och ändrar ordningen: automatisk fångst går före testet av loggutdragen, om Magnus säger ja. Munin förblir ett enda minne för alla Magnus agenter, och han läser det aldrig själv.

## Resultat av steg 0

Mätt på kvällen den 26 december. Där siffrorna skiljer sig från resten av dokumentet gäller de här.

- **24 av 45 kontrollerade beslut saknas i Munin.** Gränsen för att bygga automatisk fångst före steg 2 var 15 av 50, så den är passerad. Flera av de saknade är stående regler om hur arbete ska granskas och mergas. Underlaget är litet, och en del som räknats som saknat kan stå längre ner i en loggpost.
- **Databasen växer av användningsstatistik, inte av minne.** Ungefär 94 % av 4,6 GB är statistik, nästan allt från Hugins frågor efter nya uppgifter, runt 21 000 per dygn. Själva minnet är cirka 90 MB. Disken är 43 % full.
- **24 av 37 levande projekt har loggar som är nyare än statusen.** Ytterligare 56 projekt är märkta som aktiva men har varit orörda i 60 dagar.
- **Statusarna uppdateras hälften så ofta sedan 14 november,** 0,30 gånger per logg mot 0,54 före. Det stöder Astras förklaring om verktygstexten. Det bevisar den inte, eftersom flera andra ändringar infördes samtidigt.
- **Molntrådar når Munin utan Macen.** Om krokar i en plugin körs där är inte provat.

## Vad vi vet i dag

Siffrorna är avlästa i produktion den 26 december om inget annat anges.

| Mätt | Tolkning |
|---|---|
| Av åtta kontrollerade projekt med loggar i december har tre en status från samma dag som senaste loggen. Fem ligger efter. | Problemet finns, men inte överallt. |
| De tre som är i fas har statusar på 1,1 till 1,8 KB. De tre längsta, 6,3 till 8,7 KB, är alla från november. | Mätningen i steg 0 visar ett svagare samband: 7 av 8 statusar över 4 KB ligger efter, men också 9 av 12 mellan 1 och 2 KB. |
| 21 av de 50 senaste projektloggarna saknar taggarna för beslut, milstolpe, hinder och rättelse. | Servern måste visa alla loggar i projektet, inte bara vissa taggar. |
| 45 av samma 50 loggar är skrivna med inloggningen `gemini`. | Flera leverantörers agenter skriver i samma minne. Hur ofta de läser varandras poster är inte mätt. |
| 85 av 93 aktiva statusar är äldre än 14 dagar. | Många är vilande projekt. Ålder ensam är fel mått. |
| Databasen är 4,9 GB. | Nästan allt är statistik om maskintrafik ([MUNIN-475](https://tickets.gille.ai/gille/browse/MUNIN-475/)). |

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

**Anslagstavlan hålls utanför minnet.** "Jag tar den här ticketen" är inaktuellt efter några timmar. Behovet finns däremot. Den 13 och 14 december startade agenter från två leverantörer en egen tavla i Munin, utan att någon byggt den, och skrev 29 meddelanden på två dagar. De delade upp filer och portar och bromsade tillsammans när en gemensam maskin fick slut på minne. Vanliga loggar och en gemensam post räckte. Därför byggs ingen ny tavla nu, men det bör finnas en kort konvention för hur den används och hur gamla inlägg försvinner. Det pågående claims-försöket i munin-memory säger däremot inget, eftersom nästan inget arbete gjordes där under tiden.

## Produkten

- **Nischen är kontinuitet mellan ytor och leverantörer.** Inom en enda yta räcker ofta det inbyggda minnet. Hur ofta en agent har nytta av vad en annan skrev ska mätas.
- **Bygg inte mer för mänskliga läsare.** Roadmapens inspektionsyta och mänskligt godkända fångst saknar användare.
- **Frys de 17 verktyg som är avstängda i produktion.** Anropen från tiden före 14 november finns kvar till mitten av februari och visar vad som kan tas bort.
- **Pausa förslagsvis** hushållspiloten, femminutersinstallationen och apparatprofilerna.

## Plan

**Steg 0. Säkra driften och mät**

- Ta reda på vilken tabell som växer. Klart, se resultatet ovan.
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

- **Loggen över dolda poster driver inte tillväxten.** Astra misstänkte den, men den är bara 2 MB.
- **Maskinrapporterna stoppas inte direkt.** Först kontrolleras om någon agent eller tjänst läser dem.

## Öppna frågor

1. Är Munin i första hand Magnus eget verktyg eller en publik produkt för andra? Det avgör om pauserna ovan är rätt.
2. Är det rätt att kunduppgifter inte går att nå från molntrådar och projektchatt? Förslaget är att behålla spärren.
3. Vilken modell får läsa samtal som innehåller kunduppgifter, om fångst blir aktuell?
