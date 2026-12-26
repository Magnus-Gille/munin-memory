# Uppdrag till Astra: granska hypotesen för Munin

Läs `hypotes-v3.md` (huvudtexten), `hypotes-v1.md` och `fable-granskning.md` i samma mapp, samt repot munin-memory: AGENTS.md, docs/vision.md, docs/roadmap.md, src/tools.ts, src/consolidation.ts, src/db.ts och src/surface.ts. Läs bara; ändra inget i repot, Munin eller Plane.

Opus och Fable är redan överens om huvudlinjen. Din uppgift är att hitta det båda missat, inte att putsa texten.

Pröva särskilt:

1. **Tesen.** Är dubbelskrivningen av logg och status verkligen det viktigaste att lösa? Bygg det starkaste fallet för "tunt Munin" och för att automatisk fångst ska gå först.
2. **Beläggen.** Vilka slutsatser bär inte siffrorna? Kontrollera påståendena om koden mot filerna.
3. **Provet.** Kan steg 0 och 1 ge ett tydligt nej? Är gränserna 10 %, 30 % och sex svar rimliga? Hur mäts läsningarna när `opened_result` bara loggas efter en tidigare sökning i samma session?
4. **Loggar i statussvaret.** Tokenkostnad, sekretess, behörighet och risken att förgiftade loggar hamnar bredvid statusen.
5. **Ordningen.** Vad kan strykas helt? Vad är det minsta som ger nästan hela värdet?

Svara på svenska med:
- fynd i viktighetsordning, vart och ett med belägg (fil och rad, ticket eller mätning) och föreslagen ändring,
- vad du inte kunde kontrollera,
- ett omdöme: behåll, ändra eller förkasta hypotesen, och varför.
