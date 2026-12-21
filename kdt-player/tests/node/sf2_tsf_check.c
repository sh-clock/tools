/* sf2_tsf_check.c — third-party SF2 player validation for the VAB->SF2 exporter.
 *
 * Loads exported .sf2 files with TinySoundFont (Bernhard Schelling, MIT — vendored
 * in tsf.h; https://github.com/schellingb/TinySoundFont), starts one note per
 * requested preset and reports the rendered peak amplitude and active voice count.
 * The Node test (sf2Export.test.mjs) builds a manifest and asserts on the output,
 * so all expectations live in one place.
 *
 * Manifest format (tab separated), one line per note to render:
 *   <sf2-path>\t<preset-index>\t<midi-key>\t<velocity-float>
 * Output per line:
 *   RES <sf2-path> <preset-index> <key> <noteon-ret> <voices> <peak-amplitude>
 * plus a final "COUNT <n> OK" line. Exit code 0 unless an internal error occurred
 * (load failures are reported as RES lines with noteon -2).
 *
 * Build: cc -O2 -o sf2_tsf_check sf2_tsf_check.c -lm
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define TSF_IMPLEMENTATION
#include "vendor/tsf.h"

#define RENDER_SECONDS 3
#define RENDER_RATE 44100
#define BLOCK 512

int main(int argc, char** argv)
{
    FILE* mf;
    char line[4096];
    int count = 0, failures = 0;

    if (argc != 2) { fprintf(stderr, "usage: %s manifest\n", argv[0]); return 2; }
    mf = fopen(argv[1], "r");
    if (!mf) { fprintf(stderr, "cannot open manifest %s\n", argv[1]); return 2; }

    while (fgets(line, sizeof(line), mf)) {
        char path[3800];
        int preset, key;
        double vel;
        tsf* f;
        char* tab1, * tab2, * tab3;
        float buf[BLOCK];
        int i, noteon_ret = 0, voices = 0, blocks;
        double peak = 0.0;

        line[strcspn(line, "\r\n")] = '\0';
        tab1 = strchr(line, '\t');
        tab2 = tab1 ? strchr(tab1 + 1, '\t') : NULL;
        tab3 = tab2 ? strchr(tab2 + 1, '\t') : NULL;
        if (!tab1 || !tab2 || !tab3) { fprintf(stderr, "bad manifest line: %s\n", line); failures++; continue; }
        *tab1 = *tab2 = *tab3 = '\0';
        snprintf(path, sizeof(path), "%s", line);
        preset = atoi(tab1 + 1);
        key = atoi(tab2 + 1);
        vel = atof(tab3 + 1);

        f = tsf_load_filename(path);
        if (!f) {
            printf("RES %s %d %d -2 0 0\n", path, preset, key);
            failures++;
            count++;
            continue;
        }
        tsf_set_output(f, TSF_MONO, RENDER_RATE, 0);
        /* fresh tsf has no active notes; nothing to reset */
        noteon_ret = tsf_note_on(f, preset, key, (float)vel);
        voices = tsf_active_voice_count(f);
        blocks = (RENDER_SECONDS * RENDER_RATE) / BLOCK;
        for (i = 0; i < blocks; i++) {
            int j;
            tsf_render_float(f, buf, BLOCK, 1);
            for (j = 0; j < BLOCK; j++) {
                double a = buf[j] < 0 ? -(double)buf[j] : (double)buf[j];
                if (a > peak) peak = a;
            }
        }
        printf("RES %s %d %d %d %d %.9g\n", path, preset, key, noteon_ret, voices, peak);
        count++;
        tsf_close(f);
    }
    fclose(mf);
    printf("COUNT %d %d\n", count, failures);
    return failures ? 1 : 0;
}
