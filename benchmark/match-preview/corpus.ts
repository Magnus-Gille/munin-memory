/** Synthetic notes, queries and distractors for the MUNIN-447 holdout; also used by the fusion probe (MUNIN-463). */
export type Lang = "sv" | "en";
export type Position = "start" | "middle" | "end";
export type Kind = "single" | "multiword" | "multi_occurrence" | "semantic";

export interface Case {
  key: string;
  kind: Kind;
  lang: Lang;
  position: Position;
  marker: string;
  content: string;
  query: string;
}

const POSITIONS: Position[] = ["start", "middle", "end"];

const FILL: Record<Lang, string[]> = {
  sv: [
    "Mötet började med en kort genomgång av veckoplaneringen. ",
    "Några punkter sköts upp till nästa tillfälle. ",
    "Anteckningarna sparades i den vanliga mappen. ",
    "Ingen av punkterna krävde något särskilt ställningstagande. ",
  ],
  en: [
    "The meeting opened with a short review of the weekly planning. ",
    "A few items were postponed until the next session. ",
    "Notes were saved in the usual folder. ",
    "None of the items required any particular position. ",
  ],
};

/** ~1,300 chars of neutral text, rotated so blocks are not identical. */
function fill(lang: Lang, salt: number): string {
  const parts = FILL[lang];
  let out = "";
  for (let i = 0; out.length < 1_280; i++) out += parts[(i + salt) % parts.length];
  return out;
}

function place(lang: Lang, position: Position, salt: number, sentence: string, aside = ""): string {
  const a = fill(lang, salt);
  const b = fill(lang, salt + 1);
  if (position === "start") return sentence + a + aside + b;
  if (position === "middle") return aside + a + sentence + b;
  return aside + a + b + sentence;
}

const letter = (i: number) => String.fromCharCode(97 + i);

export function lexicalCases(): Case[] {
  const cases: Case[] = [];
  for (let i = 0; i < 12; i++) {
    const lang: Lang = i % 2 === 0 ? "sv" : "en";
    const position = POSITIONS[i % 3];
    const s = `trelvan${letter(i)}x`;
    const marker = `SVAR-${2000 + i}`;
    cases.push({
      key: `single-${i}`, kind: "single", lang, position, marker,
      content: place(lang, position, i, lang === "sv"
        ? `Beslut: vi gick över till ${s} eftersom ${marker} gav stabilast drift. `
        : `Decision: we switched to ${s} because ${marker} gave the most stable operation. `),
      query: lang === "sv" ? `varför bytte vi till ${s}` : `why did we switch to ${s}`,
    });

    const p = `brimsol${letter(i)}x`;
    const c = `kadrett${letter(i)}x`;
    const m2 = `SVAR-${3000 + i}`;
    cases.push({
      key: `multiword-${i}`, kind: "multiword", lang, position, marker: m2,
      content: place(lang, position, i + 1, lang === "sv"
        ? `Beslut: ${p} får ansvar för ${c} från och med nu, eftersom ${m2} visade kortast ledtid. `
        : `Decision: ${p} takes over responsibility for ${c} from now on, because ${m2} showed the shortest lead time. `),
      query: lang === "sv" ? `vem ansvarar för ${c} och varför ${p}` : `who is responsible for ${c} and why ${p}`,
    });

    const t1 = `vostrel${letter(i)}x`;
    const t2 = `palling${letter(i)}x`;
    const m3 = `SVAR-${4000 + i}`;
    const aside = lang === "sv" ? `${t1} nämndes kort i förbigående. ` : `${t1} came up briefly in passing. `;
    const decision = lang === "sv"
      ? `Beslut: ${t1} ersätter ${t2} eftersom ${m3} visade lägre kostnad. `
      : `Decision: ${t1} replaces ${t2} because ${m3} showed lower cost. `;
    // For start-position notes the lone mention sits deep, so a scorer that
    // anchored on any occurrence would move the window away from the evidence.
    const content = position === "start"
      ? decision + fill(lang, i) + aside + fill(lang, i + 1)
      : place(lang, position, i + 2, decision, aside);
    cases.push({
      key: `multi-occurrence-${i}`, kind: "multi_occurrence", lang, position, marker: m3, content,
      query: lang === "sv" ? `vad ersätter ${t2}, är det ${t1}` : `what replaces ${t2}, is it ${t1}`,
    });
  }
  return cases;
}

const SEMANTIC: Array<{ lang: Lang; sentence: (m: string) => string; query: string }> = [
  { lang: "sv", sentence: (m) => `Beslut: barnens cyklar förvaras i det låsta förrådet vid garaget eftersom ${m} visade att två stölder skett på gatan. `, query: "var parkeras ungarnas tvåhjulingar" },
  { lang: "en", sentence: (m) => `Decision: the nightly database copies now go to an object store in another city because ${m} proved a single disk at home was too fragile. `, query: "where are backups stored offsite" },
  { lang: "sv", sentence: (m) => `Beslut: semestern bokas till juli i fjällen eftersom ${m} visade lägst priser på stugorna då. `, query: "när åker vi på sommarledighet till bergen" },
  { lang: "en", sentence: (m) => `Decision: login for the phone app now uses passkeys instead of passwords because ${m} showed fewer support tickets. `, query: "how do mobile users authenticate" },
  { lang: "sv", sentence: (m) => `Beslut: matinköpen görs online med hemleverans på torsdagar eftersom ${m} sparade två timmar i veckan. `, query: "hur handlar vi livsmedel" },
  { lang: "en", sentence: (m) => `Decision: the newsletter is written in plain text, not HTML, because ${m} found that readers opened it more often. `, query: "email layout chosen for our bulletin" },
  { lang: "sv", sentence: (m) => `Beslut: bilen byts mot en elbil under våren eftersom ${m} visade lägre totalkostnad över fem år. `, query: "vilket fordon ska ersätta det gamla" },
  { lang: "en", sentence: (m) => `Decision: the heating in the workshop switches off at night because ${m} measured a large saving in electricity. `, query: "when is the garage warmth turned down" },
  { lang: "sv", sentence: (m) => `Beslut: läkartiderna samlas i en gemensam kalender eftersom ${m} visade att flera besök krockat. `, query: "var noteras sjukvårdsbesöken" },
  { lang: "en", sentence: (m) => `Decision: invoices are paid on the last Friday of each month because ${m} matched the client's payment cycle. `, query: "schedule for settling bills" },
  { lang: "sv", sentence: (m) => `Beslut: källaren isoleras om under hösten eftersom ${m} visade fukt i väggarna. `, query: "vilket renoveringsarbete planeras för nedervåningen" },
  { lang: "en", sentence: (m) => `Decision: the team meets in person every second Tuesday because ${m} showed remote-only weeks slowed reviews. `, query: "how often is the crew gathering face to face" },
];

export function semanticCases(): Case[] {
  return SEMANTIC.map((s, i) => {
    const marker = `SVAR-${5000 + i}`;
    const position = POSITIONS[i % 3];
    return {
      key: `semantic-${i}`, kind: "semantic" as const, lang: s.lang, position, marker,
      content: place(s.lang, position, i + 3, s.sentence(marker)),
      query: s.query,
    };
  });
}

export function distractors(): Array<{ key: string; content: string }> {
  const out: Array<{ key: string; content: string }> = [];
  for (let i = 0; i < 12; i++) {
    const sv = i % 2 === 0;
    out.push({
      key: `distractor-${i}`,
      content: sv
        ? `Kort notis: kadrett${letter(i)}x och palling${letter(i)}x nämndes på ett möte utan beslut.`
        : `Short note: kadrett${letter(i)}x and palling${letter(i)}x were mentioned in a meeting without a decision.`,
    });
  }
  return out;
}
