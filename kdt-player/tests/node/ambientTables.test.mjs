// ambientTables.test.mjs — snapshot the browser's ambient lookup tables against
// the decomp (agent C C14): a regression in AMBIENT_FILES (wrong task row or
// depth index) must fail HERE, not silently change browser playback while
// compare.js --extra (which derives depth through the same table now) stays
// green by coincidence.
//
// Expected values transcribed from silent-hill-decomp:
//   src/bodyprog/sound/audio_data.USA.inc  (rows 0..44 → tasks 160..204)
//   src/bodyprog/sound/sd_dat.c:31-37      (g_Sd_ReverbDepths, 36 entries)
//   g_Sd_AmbienceTaskLoad[40]              (song_control.c:38-44)
import { AMBIENT_FILES, SD_REVERB_DEPTHS, lookupAmbient } from '../../js/core/ambient.js';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

let fails = 0;
const ok = (c, msg) => { console.log((c ? 'PASS  ' : 'FAIL  ') + msg); if (!c) fails++; };

// 1. SD_REVERB_DEPTHS: verbatim g_Sd_ReverbDepths (sd_dat.c:31-37)
const EXPECT_DEPTHS = [20,10,40,40,60,60,60,20,20,20,40,40,60,60,60,60,40,20,20,60,60,120,20,10,20,60,20,20,120,20,20,40,40,40,20,0];
ok(SD_REVERB_DEPTHS.length === 36, `SD_REVERB_DEPTHS length 36 (got ${SD_REVERB_DEPTHS.length})`);
ok(EXPECT_DEPTHS.every((v, i) => SD_REVERB_DEPTHS[i] === v), 'SD_REVERB_DEPTHS verbatim g_Sd_ReverbDepths');

// 2. AMBIENT_FILES: task numbering = 160 + row index in audio_data.USA.inc
//    (rows 0..44; the loader applies depths only for tasks 170..204,
//    sd_call.c:1313 — COATION/FIRST (161/162) are in the table with depth null)
const EXPECT_FILES = {
  'COATION.VAB': 161, 'FIRST.VAB': 162,
  'MEP000.VAB': 170, 'MAP001.VAB': 171, 'MEP100.VAB': 172, 'MEP101.VAB': 173, 'MEP102.VAB': 174,
  'MEP103.VAB': 175, 'MAP105.VAB': 176, 'MAP106.VAB': 177, 'MAP200.VAB': 178, 'MAP201.VAB': 179,
  'MAP300.VAB': 180, 'MAP301.VAB': 181, 'MAP302.VAB': 182, 'MAP303.VAB': 183, 'MAP304.VAB': 184,
  'MAP305.VAB': 185, 'MAP306.VAB': 186, 'MAP401.VAB': 187, 'MAP402.VAB': 188, 'MAP403.VAB': 189,
  'MAP405.VAB': 190, 'MAP500.VAB': 191, 'MAP501.VAB': 192, 'MEP502.VAB': 193, 'MAP503.VAB': 194,
  'MAP600.VAB': 195, 'MAP601.VAB': 196, 'MAP602.VAB': 197, 'MAP603.VAB': 198, 'MEP604.VAB': 199,
  'MAP700.VAB': 200, 'MAP701.VAB': 201, 'MAP702.VAB': 202, 'MAP703.VAB': 203, 'MAP001_2.VAB': 204,
};
const byName = new Map(Object.entries(AMBIENT_FILES).map(([k, v]) => [k.toUpperCase() + '.VAB', { name: k.toUpperCase() + '.VAB', ...v }]));
for (const [name, task] of Object.entries(EXPECT_FILES)) {
  const e = byName.get(name);
  ok(!!e, `${name} present in AMBIENT_FILES`);
  if (e) ok(e.task === task, `${name} task ${task} (got ${e.task})`);
}
// depth = g_Sd_ReverbDepths[task-170] for tasks 170..204; null outside (161/162)
for (const [name, e] of Object.entries(AMBIENT_FILES)) {
  const expectDepth = e.task >= 170 && e.task <= 204 ? SD_REVERB_DEPTHS[e.task - 170] : null;
  ok(e.depth === expectDepth, `${name} depth ${expectDepth} (got ${e.depth})`);
}
// BASE/Weapon rows must NOT be in the ambient table (BaseAudio/Weapon types)
ok(!byName.has('BASE.VAB'), 'BASE.VAB excluded (BaseAudio type)');
ok(!byName.has('DRILL.VAB'), 'DRILL.VAB excluded (Weapon type)');

// 3. lookupAmbient: case-insensitive; unknown → null
ok((lookupAmbient('map302.vab') || {}).depth === 60, 'lookupAmbient case-insensitive map302 → 60');
ok(lookupAmbient('NOSUCH.VAB') === null || (lookupAmbient('NOSUCH.VAB') || {}).depth == null, 'lookupAmbient unknown → null');

// 4. cross-check against the decomp checkout when present (kept under
//    /home/z/my-project/ref/silent-hill-decomp — the persistent ref location)
const decomp = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../ref/silent-hill-decomp');
try {
  const inc = readFileSync(resolve(decomp, 'include/bodyprog/sound/audio_data.USA.inc'), 'utf8');
  const rows = [...inc.matchAll(/\/\* (\S+\.VAB)\s+\*\/ \{ AudioType_(\w+),\s*(\d+),\s*(\d+),\s*(\d+),\s*(\d+)\s+\}/g)];
  let nAmb = 0;
  for (const r of rows) {
    const name = r[1], type = r[2];
    const idx = rows.indexOf(r);
    const task = 160 + idx;
    if (type === 'Ambient') {
      nAmb++;
      const e = byName.get(name);
      ok(!!e && e.task === task, `decomp row ${name} (task ${task}) in AMBIENT_FILES`);
    }
  }
  ok(nAmb === 37, `decomp has 37 AudioType_Ambient rows (got ${nAmb})`);
} catch (e) {
  console.log(`INFO  decomp not present at ${decomp} — skipped the live cross-check`);
}

console.log(fails === 0 ? 'ALL ambientTables tests PASSED' : `FAILURES: ${fails}`);
process.exit(fails === 0 ? 0 : 1);
