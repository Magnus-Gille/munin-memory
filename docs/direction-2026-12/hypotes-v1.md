# Hypotes v1: så bör Munin utvecklas

> Ersatt av [version 3](hypotes-v3.md). Innehåller sakfel som rättas i [Fables granskning](fable-granskning.md).

2026-12-26 · Skriven av Claude Opus 5.6 · Underlag för iteration av Fable och därefter Astra. Inget är beslutat.

## 1. Hypotesen

Munins största problem är inte att för lite sparas. Det är att det som kallas "nuläge" inte hålls aktuellt, och att en agent inte ser det när den läser.

Därför bör Munin gå från ett förråd som agenter förväntas städa till en liggare där

1. händelser läggs till och aldrig skrivs om,
2. varje nulägesuppgift visar vilket underlag den bygger på och vad som hänt sedan dess,
3. sammanfattningar är härledda, källbelagda och går att kasta och bygga om.

Produkten är ett gemensamt minne för agenter från olika leverantörer. Magnus är den som har nytta av det, men han läser det aldrig själv.

## 2. Belägg

Avläst i produktion 2026-12-26 via Macens Munin-anslutning, om inget annat anges.

| Iakttagelse | Vad den talar för |
|---|---|
| 85 av 93 aktiva statusar är äldre än 14 dagar. | Nuläget underhålls inte. Vissa kan vara korrekta ändå; ålder är inte samma sak som fel. |
| Munins egen status är från 14 november och anger v0.7.3 i produktion. Sedan dess finns 12 loggar, bland annat om driftsättningar 8 och 11 december. | Loggarna skrevs. Statusen följde inte med. |
| Den automatiska sammanfattningen av samma projekt, skriven 19 december, anger också v0.7.3. | Konsolideringen för felet vidare, eftersom den ska behandla statusen som sanning (MUNIN-466). |
| Alla vanliga skrivningar har `principal_id: owner`. | Det går inte att se om Magnus sa något, om en agent drog en slutsats eller vilken klient som skrev. |
| Produktionen visar 8 av 25 verktyg sedan 14 november. Granskningsinkorgen är inte ett av dem. | 17 verktyg används inte av agenterna i dag. |
| Magnus läser aldrig i Munin. | Granskningsinkorg, inspektionsyta och "human-controlled capture" i roadmapen saknar användare. |
| Claims-försöket: 0 poster under `claims/` och 0 rapporterade kursändringar efter 7 av 14 dagar. | Antingen behövs inte samordningen eller så följs inte konventionen. Försöket skiljer inte på det. |
| Databasen var 3,4 GB den 3 december och växte cirka 57 MB per dag (MUNIN-454), med cirka 15 000 poster den 14 november. | Det mesta är troligen inte minnesinnehåll. Orsaken är inte utredd. |
| Sökningen hittade rätt underlag i 91 % av fallen, men 53 % av svaren blev rätt (MUNIN-342). | Mer sökmaskineri är inte första åtgärden. |

Det här vet vi inte: hur ofta en gammal status faktiskt lett till fel, hur många beslut som aldrig loggas, och hur ofta en agent läser något som en annan leverantörs agent skrev.

## 3. Målarkitektur

**Lager 1, händelser.** Beslut, milstolpar, observationer och sessionsnotiser. Bara tillägg. Dagens loggar, plus automatisk fångst om den visar sig behövas.

**Lager 2, nuläge.** Statusar och varaktiga fakta om projekt, kunder och personer. Agenter skriver dem. Vid läsning räknar servern ut hur många nyare händelser som finns och skickar med de viktigaste. En agent som läser en gammal status får alltså rättelsen i samma svar, utan modellanrop. Agenten uppdaterar sedan statusen.

**Lager 3, härlett.** Synteser, åtaganden, mönster. Varje påstående pekar på en händelse. Raderas och byggs om fritt. Rankas aldrig över lager 1 och 2.

**Ursprung gäller alla lager.** Varje post får två sorters uppgifter:
- Verifierat av servern: principal, klient, session, tid.
- Påstått av skribenten: Magnus sa det, agenten observerade det, agenten drog slutsatsen, extern källa.

Ett påstått ursprung får sänka förtroendet men aldrig höja det. Annars kan en förgiftad text göra sig till ägaren.

**Samordning ligger utanför minnet.** Claims är kortlivade och ska inte indexeras, konsolideras eller bli minne.

**En regel behöver skrivas om.** AGENTS.md säger att konsolideringen inte får köra över "human-maintained status truth". Ingen status underhålls av en människa. Skyddet behövs fortfarande, men skälet är att en syntes utan källor inte ska ersätta en källbelagd uppgift.

## 4. Produkten

- **Nisch:** kontinuitet över leverantörsgränser. Claude-projekt, Claude Code och andra verktyg får egna minnen och kommer att vara bättre på sitt eget. Munin är värt sitt underhåll bara om agenter läser över gränserna.
- **Mindre yta:** frys de 17 verktyg som inte visas. Bygg inget nytt på dem. Ta bort dem om inget behov dyker upp på 60 dagar.
- **Stryk ur roadmapen:** inspektionsyta för människor och mänskligt godkänd fångst.
- **Pausa:** hushållspiloten, onboarding på fem minuter och apparatprofilerna, tills Munin bevisligen fungerar för den användare som finns.

## 5. Plan med grindar

**Steg 0: mät.**
- Provet: 30 verkliga frågor med facit från git, Plane och kalender. Mät rätt svar, och hur ofta en gammal uppgift ges som sanning.
- Fångstgapet: ta 20 avslutade sessioner och räkna beslut som saknas i Munin.
- Databasen: vad är det som växer?
- Krokarna: skriv en testrad från en plugin lokalt, i en molntråd och i projektchatten.
- Claims: utvärdera 2 januari.

**Steg 1: gör inaktuellt synligt.** MUNIN-466 steg 1 och MUNIN-441 (versionshistorik). Grind: gamla uppgifter som ges som sanning ska minst halveras i provet.

**Steg 2: ursprung.** Klient och session på varje skrivning, samt påstått ursprung. Ger också måttet på läsning över gränser.

**Steg 3: automatisk fångst, bara om fångstgapet är minst 20 %.** Skriver bara händelser, aldrig nuläge. Löpande med sessions-id, så att inget sparas dubbelt. Namespace väljs av servern från repo och projekt.

**Steg 4: källbelagd härledning.** MUNIN-465. Därefter prova om en källbelagd process får uppdatera statusar själv.

**Steg 5: samordning, bara om claims-försöket visar behov.**

## 6. Vad som skulle visa att hypotesen är fel

| Utfall | Slutsats |
|---|---|
| Agenter svarar rätt trots gamla statusar. | Färskhet är inte flaskhalsen. |
| Fångstgapet är stort och färskhetsfelen få. | Fångst ska gå först. |
| Nästan all läsning sker inom samma leverantör. | Nischen finns inte. Överväg att avveckla eller krympa Munin. |
| Agenter ser varningen men litar ändå på statusen. | Signal räcker inte. Statusen måste uppdateras automatiskt. |

## 7. Öppna frågor

1. Räcker en signal vid läsning, eller bör statusen härledas helt från händelserna?
2. Går det att ta fram ett facit utan att belasta Magnus?
3. Ska Munin fortsätta vara en publik produkt för andra, eller i första hand Magnus eget verktyg?
4. Vilken modell får läsa sessioner som innehåller kunduppgifter?
