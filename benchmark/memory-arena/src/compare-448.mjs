// MUNIN-448: paired comparison of the v2 and v3 (status dates in the source) blind judgments of the
// same frozen answers. Unblinds both with their own keys and pairs by cell. Also checks the controls.
// Usage: node src/compare-448.mjs results results-v071 results-lean > ../memory-arena-448.md
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONTROLS } from './controls-448.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function load(dir) {
  const key = JSON.parse(fs.readFileSync(path.join(dir, 'key.json'), 'utf8'));
  const byQid = new Map(); // last record wins
  for (const l of fs.readFileSync(path.join(dir, 'judgments.jsonl'), 'utf8').split('\n').filter(Boolean)) {
    const j = JSON.parse(l); byQid.set(j.qid, j);
  }
  const out = new Map(); // `${qid}|${cell}` -> grade
  for (const [qid, j] of byQid) for (const g of j.grades) {
    const cell = key[`${qid}:${g.label}`];
    if (cell) out.set(`${qid}|${cell}`, g);
  }
  return { out, qids: [...byQid.keys()] };
}
const arm = (cell) => cell.replace(/__r\d+$/, '');
const lines = ['# MUNIN-448 re-judge: v2 vs v3 (status dates in source)', ''];
let controlFail = 0;
for (const set of process.argv.slice(2)) {
  const v2 = load(path.join(ROOT, set, 'blind-codex-v2'));
  const v3 = load(path.join(ROOT, set, 'blind-codex-v3'));
  lines.push(`## ${set}`, '', `Questions re-judged: ${v3.qids.sort().join(', ')}`, '');
  const agg = new Map();
  const changed = [];
  for (const [k, g3] of v3.out) {
    const [qid, cell] = k.split('|');
    if (cell.startsWith('control:')) {
      const exp = CONTROLS[qid].find((c) => c.cell === cell).expect;
      const ok = Object.entries(exp).every(([f, v]) => g3[f] === v);
      if (!ok) controlFail++;
      lines.push(`- Control ${qid} ${cell}: score ${g3.score}, hallucinated ${g3.hallucinated} — ${ok ? 'PASS' : 'FAIL'} (${g3.rationale})`);
      continue;
    }
    const g2 = v2.out.get(k);
    if (!g2) continue;
    const a = (agg.get(arm(cell)) ?? agg.set(arm(cell), { n: 0, s2: 0, s3: 0, h2: 0, h3: 0, st2: 0, st3: 0 }).get(arm(cell)));
    a.n++; a.s2 += g2.score; a.s3 += g3.score; a.h2 += g2.hallucinated; a.h3 += g3.hallucinated; a.st2 += g2.stale; a.st3 += g3.stale;
    if (g2.score !== g3.score || g2.hallucinated !== g3.hallucinated || g2.stale !== g3.stale)
      changed.push(`- ${qid} ${cell}: score ${g2.score}→${g3.score}, halluc ${g2.hallucinated}→${g3.hallucinated}, stale ${g2.stale}→${g3.stale}. v2: ${g2.rationale} | v3: ${g3.rationale}`);
  }
  lines.push('', '| Arm | n | mean score v2 → v3 | hallucinated v2 → v3 | stale v2 → v3 |', '|---|---|---|---|---|');
  for (const [name, a] of [...agg].sort()) lines.push(`| ${name} | ${a.n} | ${(a.s2 / a.n).toFixed(2)} → ${(a.s3 / a.n).toFixed(2)} | ${a.h2} → ${a.h3} | ${a.st2} → ${a.st3} |`);
  lines.push('', `Changed grades (${changed.length}):`, ...changed, '');
}
lines.push(`Controls failed: ${controlFail}`);
console.log(lines.join('\n'));
