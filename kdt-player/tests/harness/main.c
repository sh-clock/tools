/* main.c — KDT+VAB reference playback driver (harness).
 *
 * Replicates the retail game's BGM startup sequence EXACTLY:
 *   SD_Init:    SdInit(); SdSetTickMode(1); SdSetStereo(); SdSetReservedVoice(24);
 *               SdStart(); SdSetTableSize(...);
 *   SD_InitStruct: SdSetAutoKeyOffMode(0); SdUtSetReverbType(1);
 *               SpuClearReverbWorkArea(1); SdUtReverbOn(); SpuSetTransferMode(0);
 *               SdUtSetReverbDepth(20,20); SdSetMVol(127,127);
 *   BGM load:   SdVabOpenHeadSticky(vabHdr, 3, 0x58F50); SdVabTransBody(vabBody, 3);
 *               SdSeqOpen(kdt, 3); SdSeqPlay(0, 1, 0); SdSeqSetVol(0, 39, 39);
 *   Then ticks: RCNT2 @ 577.8704 Hz → smf_timer(): midi_smf_main() each tick,
 *               midi_vsync()+SdAutoKeyOffCheck() every 12th tick.
 *
 * Timeline: t=0 at SdSeqPlay; sequencer tick n at sysclk (n+1)*58624 (phase convention).
 * Output: 16-bit stereo WAV @ 44100 + register event log.
 */
#include "sh_spu.h"
#include "psyq/libspu.h"
#include "psyq/libsnd.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ---- link against the real libsd ---- */
#include "bodyprog/libsd/libsd.h"

ShSpu g_spu;

/* game-side hooks (retail: nullsub / audio-idx bookkeeping only) */
static u16 g_audio_playing_idx[24];
u32 g_cur_tick = 0; /* for CC logging */
#ifdef HARNESS_DEBUG
void func_800485B0(s16 a, u8 b, u8 c, s16 d, s16 e) { printf("[DBG] note_on vo=%d note=%d ch=%d volL=%d volR=%d\n", a, b, c, d, e); }
void func_800485B8(s32 a, u8 b, u32 c)
{
    if (a == 3) /* SD_MIDI_VOL */
        printf("[CC7] tick=%u ch=%d vol=%d\n", g_cur_tick, b, c);
    else
        printf("[DBG] midi_info type=%d ch=%d val=%d\n", a, b, c);
}
#else
void func_800485B0(s16 a, u8 b, u8 c, s16 d, s16 e) { (void)a;(void)b;(void)c;(void)d;(void)e; }
void func_800485B8(s32 a, u8 b, u32 c) { (void)a;(void)b;(void)c; }
#endif
void func_800485C0(s32 idx) { if (idx >= 0 && idx < 24) g_audio_playing_idx[idx] = 0; }

#define SYSCLK_PER_SEQ_TICK 58624      /* 7328 * 8 */
#define SYSCLK_PER_SAMPLE   768
#define BGM_VAB_SPU_ADDR    0x58F50

/* ---- Game BGM layer model (from silent-hill-decomp sd_dat.c, VERBATIM) ----
 * g_Sd_SongLayerChannels[set][ch]: the layer (0..7) each MIDI channel belongs
 * to for the song played with channel-set task 0x300+set. Layer 0 = base layer
 * (channels keep their AUTHORED CC7 volume; the layer value drives the SEQUENCE
 * volume instead). Layers 1..7 are enabled/disabled by the game at runtime
 * (Bgm_LayersUpdate); steady state: enabled layer channels get CC7=127,
 * disabled get CC7=0 (Sd_MidiChannelsVolumeSet -> SdSetMidiVol -> CC7 write). */
static const u8 g_layer_rows[41][16] = {
    { 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 2, 3, 4, 5, 5, 6, 0, 0, 0, 1, 1, 1, 0, 0 },
    { 0, 2, 2, 2, 0, 4, 3, 6, 6, 5, 6, 1, 1, 1, 0, 0 },
    { 0, 2, 2, 2, 2, 2, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 1, 2, 2, 2, 2, 3, 4, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 2, 3, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 3, 5, 5, 4, 1, 1, 1, 2, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 2, 3, 4, 5, 6, 7, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 3, 3, 1, 2, 6, 4, 5, 1, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 1, 2, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 2, 3, 3, 3, 4, 5, 6, 6, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 1, 2, 3, 4, 5, 5, 5, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 2, 3, 4, 5, 6, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 2, 3, 4, 5, 6, 7, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 2, 3, 4, 4, 5, 5, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 2, 3, 3, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 2, 3, 3, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 1, 1, 1, 2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 2, 3, 4, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 2, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 1, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 2, 2, 3, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 2, 3, 4, 5, 6, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 2, 3, 3, 4, 5, 5, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 2, 3, 4, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 1, 2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 2, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 },
    { 0, 1, 1, 2, 2, 3, 3, 4, 5, 6, 7, 0, 0, 0, 0, 0 }
};

/* Song base name -> channel-set row. Derivation (session-4 audit, VERIFIED):
 *   g_BgmTaskLoad (song_control.c) is NOT alphabetical (bgmIdx 15=H2, 38=H,
 *   41=UFO; task->file via g_AudioData[54+task], audio_data.USA.inc).
 *   Cross-referenced with g_BgmChannelSetTask, the net result is simply:
 *   set == alphabetical position of the song (A2=1 ... Z4=40). */
static const struct { const char *name; u8 set; } g_song_sets[] = {
    { "A2", 1 }, { "B", 2 }, { "B2", 3 }, { "C", 4 }, { "C2", 5 }, { "D", 6 },
    { "D2", 7 }, { "E", 8 }, { "E2", 9 }, { "F", 10 }, { "F2", 11 }, { "G", 12 },
    { "G2", 13 }, { "H", 14 }, { "H2", 15 }, { "I", 16 }, { "J", 17 }, { "J2", 18 },
    { "K", 19 }, { "K2", 20 }, { "L", 21 }, { "M", 22 }, { "N", 23 }, { "O", 24 },
    { "P", 25 }, { "Q", 26 }, { "R", 27 }, { "S", 28 }, { "T", 29 }, { "T2", 30 },
    { "U", 31 }, { "UFO", 32 }, { "V", 33 }, { "W2", 34 }, { "X", 35 }, { "Y", 36 },
    { "Z", 37 }, { "Z2", 38 }, { "Z3", 39 }, { "Z4", 40 }
};

static int detect_song_set(const char *kdt_path)
{
    const char *base = strrchr(kdt_path, '/');
    base = base ? base + 1 : kdt_path;
    char name[16];
    size_t n = 0;
    while (base[n] && base[n] != '.' && n < sizeof(name) - 1) { name[n] = base[n]; n++; }
    name[n] = 0;
    for (size_t i = 0; i < sizeof(g_song_sets) / sizeof(g_song_sets[0]); i++)
        if (strcmp(name, g_song_sets[i].name) == 0)
            return g_song_sets[i].set;
    return 0; /* unknown file: no layer mapping (plays authored) */
}

static u8 *read_file(const char *path, size_t *size)
{
    FILE *f = fopen(path, "rb");
    if (!f) { fprintf(stderr, "cannot open %s\n", path); exit(1); }
    fseek(f, 0, SEEK_END);
    long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    u8 *buf = (u8 *)malloc(n);
    if (fread(buf, 1, n, f) != (size_t)n) { fprintf(stderr, "read error\n"); exit(1); }
    fclose(f);
    if (size) *size = n;
    return buf;
}

static void write_wav(const char *path, const s16 *pcm, size_t frames)
{
    FILE *f = fopen(path, "wb");
    if (!f) { perror("wav"); exit(1); }
    u32 data_bytes = (u32)(frames * 4);
    u32 riff_size = 36 + data_bytes;
    fwrite("RIFF", 1, 4, f); fwrite(&riff_size, 4, 1, f); fwrite("WAVE", 1, 4, f);
    fwrite("fmt ", 1, 4, f);
    u32 fmt_size = 16; u16 fmt = 1, ch = 2; u32 rate = 44100;
    u32 byte_rate = 44100 * 4; u16 block = 4, bits = 16;
    fwrite(&fmt_size, 4, 1, f); fwrite(&fmt, 2, 1, f); fwrite(&ch, 2, 1, f);
    fwrite(&rate, 4, 1, f); fwrite(&byte_rate, 4, 1, f); fwrite(&block, 2, 1, f);
    fwrite(&bits, 2, 1, f);
    fwrite("data", 1, 4, f); fwrite(&data_bytes, 4, 1, f);
    fwrite(pcm, 1, data_bytes, f);
    fclose(f);
}

/* ===================================================================== */
/* Session 7 modes (main.c additions; the DEFAULT path below is unchanged) */

#define AMBIENT_VAB_SPU_ADDR 0x27630   /* D_800A9FDC[AudioType_Ambient] */

typedef struct { int voice; s32 prog; s32 note; } KeyedTone;

/* common boot (SD_Init + SD_InitStruct) — identical to the default path */
static void harness_boot(void)
{
    sh_spu_init(&g_spu);
    g_spu.cnt_enable = 1;
    g_spu.cnt_mute_n = 1;
    SdInit();
    SdSetTickMode(1);
    SdSetStereo();
    SdSetReservedVoice(24);
    SdStart();
    SdSetTableSize(NULL, 16, 3);
    SdSetAutoKeyOffMode(0);
    SdUtSetReverbType(1);
    SpuClearReverbWorkArea(1);
    SdUtReverbOn();
    SpuSetTransferMode(0);
    SdUtSetReverbDepth(20, 20);
    SdSetMVol(127, 127);
}

/* per-tick body (sequencer + layer model), shared by the new modes */
static void harness_tick(u32 *tick_n, s32 *timer_sync, const u8 *layer_row,
                          u32 layer_mask, int authored_mode)
{
    g_spu.sim_time = (s64)((*tick_n + 1) * SYSCLK_PER_SEQ_TICK);
    g_cur_tick = *tick_n;
    midi_smf_main();
    if (layer_row && !authored_mode && *tick_n >= 10) {
        for (int ch = 0; ch < 16; ch++) {
            u8 v = layer_row[ch];
            if (v == 0) continue;
            SdSetMidiVol(0, ch, (layer_mask >> (v - 1)) & 1 ? 127 : 0);
        }
    }
    if (*timer_sync >= 11) {
        midi_vsync();
        SdAutoKeyOffCheck();
        *timer_sync = 0;
    }
    (*timer_sync)++;
    (*tick_n)++;
}

/* silence detector on the SPU output since `taken` (matches fulltrack.js) */
static int step_is_silent(ShSpu *spu, size_t taken)
{
    for (size_t i = taken; i < spu->out_len; i++)
        if (spu->out[i] > 3 || spu->out[i] < -3) return 0;
    return 1;
}

/* ---- KDT finite mode: stop at the first loop-back + release tail.
 *      Mirrors renderFullTrack(loop:false) step-for-step (1470-frame steps). */
static int run_kdt_finite(int argc, char **argv)
{
    const char *kdt_path = argv[1], *vab_path = argv[2];
    double seconds = atof(argv[3]);
    const char *wav_path = argc > 4 && argv[4][0] != '-' ? argv[4] : "ref_out.wav";
    int layer_set = -1; u32 layer_mask = 0x7F; int authored_mode = 0;
    for (int i = 4; i < argc; i++) {
        if (strcmp(argv[i], "--set") == 0 && i + 1 < argc) layer_set = atoi(argv[++i]);
        else if (strcmp(argv[i], "--layers") == 0 && i + 1 < argc) layer_mask = (u32)strtoul(argv[++i], NULL, 0);
        else if (strcmp(argv[i], "--authored") == 0) authored_mode = 1;
    }
    if (layer_set < 0) layer_set = detect_song_set(kdt_path);
    if (layer_set > 40) layer_set = 0;
    const u8 *layer_row = layer_set ? g_layer_rows[layer_set] : NULL;

    size_t kdt_size, vab_size;
    u8 *kdt = read_file(kdt_path, &kdt_size);
    u8 *vab = read_file(vab_path, &vab_size);

    harness_boot();
    VabHdr *vh = (VabHdr *)vab;
    s32 vab_id = SdVabOpenHeadSticky(vab, 3, BGM_VAB_SPU_ADDR);
    if (vab_id < 0) { fprintf(stderr, "SdVabOpenHeadSticky failed\n"); return 1; }
    u32 vh_size = 0xA20 + (u32)vh->ps * 0x200;
    if (SdVabTransBody(vab + vh_size, vab_id) < 0) { fprintf(stderr, "SdVabTransBody failed\n"); return 1; }
    if (SdSeqOpen((s32 *)kdt, 3) < 0) { fprintf(stderr, "SdSeqOpen failed\n"); return 1; }
    SdSeqPlay(0, 1, 0);
    SdSeqSetVol(0, (40 * 128) >> 7, (40 * 128) >> 7);

    u32 prev_loc[32];
    for (int i = 0; i < 32; i++) prev_loc[i] = smf_song[0].tracks_0[i].mf_data_loc_0;
    int looped = 0, stopped = 0;
    u32 tick_n = 0; s32 timer_sync = 0;
    size_t taken = 0;
    s64 cap = (s64)(seconds * 33868800.0);
    size_t silent_steps = 0, tail_steps = 0;
    const size_t STEP_FRAMES = 1470;
    for (;;) {
        s64 step_end = (s64)(((double)(g_spu.out_len / 2 + STEP_FRAMES)) * 768.0);
        if (step_end > cap) break;
        /* run all sequencer ticks inside this step */
        while ((s64)((tick_n + 1) * SYSCLK_PER_SEQ_TICK) <= step_end)
            harness_tick(&tick_n, &timer_sync, layer_row, layer_mask, authored_mode);
        g_spu.sim_time = step_end;
        sh_spu_advance_to(&g_spu, step_end);
        /* loop-back detection: any track data position decreased */
        if (!looped) {
            for (int tr = 0; tr < 32; tr++) {
                if (smf_song[0].tracks_0[tr].mf_data_loc_0 < prev_loc[tr]) { looped = 1; break; }
            }
        }
        for (int i = 0; i < 32; i++) prev_loc[i] = smf_song[0].tracks_0[i].mf_data_loc_0;
        /* key-off at the step boundary where looped became true — then BREAK
         * the render loop (the JS runRender does exactly this: engine.stop()
         * at the end-check, then a separate tail phase). The old inline
         * stopped-block counted the key-off step as tail step 1; when that
         * step was itself silent the 15-silence break fired one step early
         * (A12 — exposed by the authored golden B2_full_authored). */
        if (looped && !stopped) { SdSeqStop(0); stopped = 1; break; }
        taken = g_spu.out_len;
    }
    /* ---- release tail (separate loop: counts from the step AFTER the
     *      key-off step, exactly like fulltrack.js's tail phase) ---- */
    if (stopped) {
        for (;;) {
            s64 step_end = (s64)(((double)(g_spu.out_len / 2 + STEP_FRAMES)) * 768.0);
            if (step_end > cap) break;
            while ((s64)((tick_n + 1) * SYSCLK_PER_SEQ_TICK) <= step_end)
                harness_tick(&tick_n, &timer_sync, layer_row, layer_mask, authored_mode);
            g_spu.sim_time = step_end;
            sh_spu_advance_to(&g_spu, step_end);
            tail_steps++;
            if (step_is_silent(&g_spu, taken)) silent_steps++; else silent_steps = 0;
            if (silent_steps >= 15) break;
            if (tail_steps * STEP_FRAMES >= 44100 * 10) break;
            taken = g_spu.out_len;
        }
    }
    s16 *pcm; size_t pcm_len;
    if (g_spu.out) { pcm = g_spu.out; pcm_len = g_spu.out_len; g_spu.out = NULL; g_spu.out_len = 0; }
    else { pcm = sh_spu_release_output(&g_spu, &pcm_len); }
    if (pcm_len / 2 > (size_t)(seconds * 44100.0)) pcm_len = (size_t)(seconds * 44100.0) * 2;
    write_wav(wav_path, pcm, pcm_len / 2);
    printf("wrote %s: %zu frames (%.3f s) looped=%d\n", wav_path, pcm_len / 2, (double)(pcm_len / 2) / 44100.0, looped);
    return 0;
}

/* ---- ambient key-on policy (mirrors AmbientEngine.keyOnAudible) */
static int ambient_key_on(s32 vab_id, KeyedTone *keyed, int max_keyed)
{
    SD_VAB_H *vh = vab_h[vab_id].vh_addr_4;
    int n = 0;
    int c = 0;
    const int voll = (127 * 128) >> 7;   /* Sd_SfxPlay full-volume path; globalVolumeSe 128 (retail defaults, agent D D1) */
    for (int prog = 0; prog < 128 && prog < vh->vab_h.ps; prog++) {
        ProgAtr *p = &vh->vab_prog[prog];
        if (p->tones == 0) continue;
        for (int tone = 0; tone < p->tones && tone < 16; tone++) {
            VagAtr *vag = &vh->vag_atr[(c * 16) + tone];
            if (vag->vag == 0 || vag->vol == 0) continue;
            int note = (vag->min == vag->max) ? vag->min : vag->center;
            if (note >= 0x80) continue;
            int vc = 0;
            while (SpuGetKeyStatus(spu_ch_tbl[vc]) != SPU_OFF) {
                if (++vc > (sd_reserved_voice - 1)) { vc = -1; break; }
            }
            if (vc == -1) {
                vc = 0;
                while (smf_port[vc].stat_16 != 0) {
                    if (++vc > (sd_reserved_voice - 1)) { vc = -1; break; }
                }
            }
            if (vc == -1) break;
            s32 r = SdUtKeyOnV(vc, vab_id, prog, tone, note, 0, voll, voll);
            if (r != -1 && n < max_keyed) { keyed[n].voice = r; keyed[n].prog = prog; keyed[n].note = note; n++; }
        }
        c++;
    }
    return n;
}


/* ---- KDT cap-off mode: loop-on stream, cut at `seconds` with a KEY-OFF at
 *      the first step boundary at/after the cap, then the release tail.
 *      Mirrors renderFullTrack(loop:true, capKeyOff:true, streaming:false):
 *      1470-frame steps; the break is AFTER the crossing step (JS checks
 *      totalFrames >= maxFrames after the step); NO final trim (the tail is
 *      part of the render — the JS caller-side trim skips capKeyOff). */
static int run_kdt_capoff(int argc, char **argv)
{
    const char *kdt_path = argv[1], *vab_path = argv[2];
    double seconds = atof(argv[3]);
    const char *wav_path = argc > 4 && argv[4][0] != '-' ? argv[4] : "ref_out.wav";
    int layer_set = -1; u32 layer_mask = 0x7F; int authored_mode = 0;
    for (int i = 4; i < argc; i++) {
        if (strcmp(argv[i], "--set") == 0 && i + 1 < argc) layer_set = atoi(argv[++i]);
        else if (strcmp(argv[i], "--layers") == 0 && i + 1 < argc) layer_mask = (u32)strtoul(argv[++i], NULL, 0);
        else if (strcmp(argv[i], "--authored") == 0) authored_mode = 1;
    }
    if (layer_set < 0) layer_set = detect_song_set(kdt_path);
    if (layer_set > 40) layer_set = 0;
    const u8 *layer_row = layer_set ? g_layer_rows[layer_set] : NULL;

    size_t kdt_size, vab_size;
    u8 *kdt = read_file(kdt_path, &kdt_size);
    u8 *vab = read_file(vab_path, &vab_size);

    harness_boot();
    VabHdr *vh = (VabHdr *)vab;
    s32 vab_id = SdVabOpenHeadSticky(vab, 3, BGM_VAB_SPU_ADDR);
    if (vab_id < 0) { fprintf(stderr, "SdVabOpenHeadSticky failed\n"); return 1; }
    u32 vh_size = 0xA20 + (u32)vh->ps * 0x200;
    if (SdVabTransBody(vab + vh_size, vab_id) < 0) { fprintf(stderr, "SdVabTransBody failed\n"); return 1; }
    if (SdSeqOpen((s32 *)kdt, 3) < 0) { fprintf(stderr, "SdSeqOpen failed\n"); return 1; }
    SdSeqPlay(0, 1, 0);
    SdSeqSetVol(0, (40 * 128) >> 7, (40 * 128) >> 7);

    u32 tick_n = 0; s32 timer_sync = 0;
    const size_t STEP_FRAMES = 1470;
    const size_t target_frames = (size_t)(seconds * 44100.0);
    for (;;) {
        s64 step_end = (s64)(((double)(g_spu.out_len / 2 + STEP_FRAMES)) * 768.0);
        while ((s64)((tick_n + 1) * SYSCLK_PER_SEQ_TICK) <= step_end)
            harness_tick(&tick_n, &timer_sync, layer_row, layer_mask, authored_mode);
        g_spu.sim_time = step_end;
        sh_spu_advance_to(&g_spu, step_end);
        if (g_spu.out_len / 2 >= target_frames) break;   /* AFTER the step (JS order) */
    }
    SdSeqStop(0);                                        /* engine.stop() at the boundary */
    size_t taken = g_spu.out_len;
    size_t silent_steps = 0, tail_steps = 0;
    for (;;) {                                           /* release tail: no ticks (playing=false) */
        s64 step_end = (s64)(((double)(g_spu.out_len / 2 + STEP_FRAMES)) * 768.0);
        g_spu.sim_time = step_end;
        sh_spu_advance_to(&g_spu, step_end);
        tail_steps++;
        if (step_is_silent(&g_spu, taken)) silent_steps++; else silent_steps = 0;
        if (silent_steps >= 15) break;
        if (tail_steps * STEP_FRAMES >= 44100 * 10) break;
        taken = g_spu.out_len;
    }
    s16 *pcm; size_t pcm_len;
    if (g_spu.out) { pcm = g_spu.out; pcm_len = g_spu.out_len; g_spu.out = NULL; g_spu.out_len = 0; }
    else { pcm = sh_spu_release_output(&g_spu, &pcm_len); }
    write_wav(wav_path, pcm, pcm_len / 2);                /* NO trim: the tail is kept */
    printf("wrote %s: %zu frames (%.3f s) capoff\n", wav_path, pcm_len / 2, (double)(pcm_len / 2) / 44100.0);
    return 0;
}

/* ---- ambient mode: standalone VAB, no KDT (finite room-stop or plain seconds) */
static int run_ambient(int argc, char **argv)
{
    const char *vab_path = argv[1];
    /* ambient invocation: kdt_ref --ambient <file.VAB> <seconds> [out.wav] [--depth N] [--loopon] */
    const char *wav_path = "ref_out.wav";
    double seconds = 30;
    int depth = -1, loopon = 0, capoff = 0;
    /* positional: [1]=VAB [2]=seconds [3]=out.wav, then flags */
    if (argc > 2 && argv[2][0] != '-') seconds = atof(argv[2]);
    if (argc > 3 && argv[3][0] != '-') wav_path = argv[3];
    for (int i = 2; i < argc; i++) {
        if (argv[i][0] == '-' && strcmp(argv[i], "--depth") == 0 && i + 1 < argc) depth = atoi(argv[++i]);
        else if (argv[i][0] == '-' && strcmp(argv[i], "--loopon") == 0) loopon = 1;
        else if (argv[i][0] == '-' && strcmp(argv[i], "--capoff") == 0) capoff = 1;
    }
    size_t vab_size;
    u8 *vab = read_file(vab_path, &vab_size);

    harness_boot();
    VabHdr *vh = (VabHdr *)vab;
    s32 vab_id = SdVabOpenHeadSticky(vab, 2, AMBIENT_VAB_SPU_ADDR);
    if (vab_id < 0) { fprintf(stderr, "SdVabOpenHeadSticky failed\n"); return 1; }
    u32 vh_size = 0xA20 + (u32)vh->ps * 0x200;
    if (SdVabTransBody(vab + vh_size, vab_id) < 0) { fprintf(stderr, "SdVabTransBody failed\n"); return 1; }
    /* the loader's reverb-depth side effect (sd_call.c:1313) */
    if (depth > 0 && depth != 20) SdUtSetReverbDepth(depth, depth);

    KeyedTone keyed[24];
    int nkeyed = ambient_key_on(vab_id, keyed, 24);
    printf("ambient: keyed %d voices\n", nkeyed);
    if (nkeyed == 0) { fprintf(stderr, "no audible tones\n"); return 1; }

    u16 prev_addr[24];
    for (int i = 0; i < 24; i++) prev_addr[i] = 0;
    int wraps[24]; for (int i = 0; i < 24; i++) wraps[i] = 0;
    int all_once = 0, keyed_off = 0;
    u32 tick_n = 0; s32 timer_sync = 0;
    size_t taken = 0;
    s64 cap = (s64)(seconds * 33868800.0);
    size_t silent_steps = 0, tail_steps = 0;
    const size_t STEP_FRAMES = 1470;
    /* frame-exact loop-on cap: step until the FRAME count reaches the target,
     * then trim to it — matches the JS maxFrames semantics (agent C C1: the
     * step_end>cap break quantized the golden one step short) */
    const size_t target_frames = (size_t)(seconds * 44100.0);
    for (;;) {
        if (loopon && !capoff && g_spu.out_len / 2 >= target_frames) break;
        if (loopon && capoff && g_spu.out_len / 2 >= target_frames) break; /* capoff breaks AFTER the step (same value at break; the key-off below is the difference) */
        s64 step_end = (s64)(((double)(g_spu.out_len / 2 + STEP_FRAMES)) * 768.0);
        /* loop-on: the frame-exact check above owns termination (the sysclk
         * cap would break one step early); cap stays as a safety bound */
        if (step_end > cap && !loopon) break;
        if (step_end > cap + (s64)STEP_FRAMES * 768 * 2) break; /* safety */
        while ((s64)((tick_n + 1) * SYSCLK_PER_SEQ_TICK) <= step_end)
            harness_tick(&tick_n, &timer_sync, NULL, 0x7F, 0);
        g_spu.sim_time = step_end;
        sh_spu_advance_to(&g_spu, step_end);
        if (!loopon && !all_once) {
            for (int k = 0; k < nkeyed; k++) {
                u16 a = g_spu.voices[keyed[k].voice].current_address;
                if (prev_addr[keyed[k].voice] != 0 && a < prev_addr[keyed[k].voice])
                    wraps[keyed[k].voice]++;
                prev_addr[keyed[k].voice] = a;
            }
            all_once = 1;
            for (int k = 0; k < nkeyed; k++) if (wraps[keyed[k].voice] < 1) { all_once = 0; break; }
            if (all_once && !keyed_off) {
                for (int k = 0; k < nkeyed; k++)
                    SdVoKeyOff((vab_id << 8) | keyed[k].prog, keyed[k].note << 8);
                keyed_off = 1;
            }
        }
        /* room-stop at the wrap boundary — then BREAK; the tail is a separate
         * loop counting from the NEXT step (JS fulltrack.js parity; the old
         * inline block counted the key-off step as tail step 1) */
        if (keyed_off) break;
        taken = g_spu.out_len;
    }
    if (keyed_off) {
        for (;;) {
            s64 step_end = (s64)(((double)(g_spu.out_len / 2 + STEP_FRAMES)) * 768.0);
            if (step_end > cap && !loopon) break;
            if (step_end > cap + (s64)STEP_FRAMES * 768 * 2) break;
            while ((s64)((tick_n + 1) * SYSCLK_PER_SEQ_TICK) <= step_end)
                harness_tick(&tick_n, &timer_sync, NULL, 0x7F, 0);
            g_spu.sim_time = step_end;
            sh_spu_advance_to(&g_spu, step_end);
            tail_steps++;
            if (step_is_silent(&g_spu, taken)) silent_steps++; else silent_steps = 0;
            if (silent_steps >= 15) break;
            if (tail_steps * STEP_FRAMES >= 44100 * 10) break;
            taken = g_spu.out_len;
        }
    }
    if (capoff && loopon) {
        /* mirror the JS capKeyOff: the loop above broke at the cap step
         * boundary with everything still keyed; key-off here (the game's
         * room-stop chain), then the release tail on the SAME live output
         * buffer — this block runs BEFORE the release epilogue (advancing
         * after the direct release would hit a stale _out_cap / NULL out). */
        size_t silent2 = 0, tail2 = 0;
        size_t taken2 = g_spu.out_len;
        const size_t STEP2 = 1470;
        for (int k = 0; k < nkeyed; k++)
            SdVoKeyOff((vab_id << 8) | keyed[k].prog, keyed[k].note << 8);
        for (;;) {
            s64 step_end = (s64)(((double)(g_spu.out_len / 2 + STEP2)) * 768.0);
            g_spu.sim_time = step_end;
            sh_spu_advance_to(&g_spu, step_end);
            tail2++;
            if (step_is_silent(&g_spu, taken2)) silent2++; else silent2 = 0;
            if (silent2 >= 15) break;
            if (tail2 * STEP2 >= 44100 * 10) break;
            taken2 = g_spu.out_len;
        }
        s16 *pcmc; size_t pcmc_len;
        if (g_spu.out) { pcmc = g_spu.out; pcmc_len = g_spu.out_len; g_spu.out = NULL; g_spu.out_len = 0; }
        else { pcmc = sh_spu_release_output(&g_spu, &pcmc_len); }
        write_wav(wav_path, pcmc, pcmc_len / 2);
        printf("wrote %s: %zu frames (%.3f s) ambient capoff\n", wav_path, pcmc_len / 2, (double)(pcmc_len / 2) / 44100.0);
        return 0;
    }
    s16 *pcm; size_t pcm_len;
    if (g_spu.out) { pcm = g_spu.out; pcm_len = g_spu.out_len; g_spu.out = NULL; g_spu.out_len = 0; }
    else { pcm = sh_spu_release_output(&g_spu, &pcm_len); }
    if (pcm_len / 2 > (size_t)(seconds * 44100.0)) pcm_len = (size_t)(seconds * 44100.0) * 2;
    write_wav(wav_path, pcm, pcm_len / 2);
    printf("wrote %s: %zu frames (%.3f s)\n", wav_path, pcm_len / 2, (double)(pcm_len / 2) / 44100.0);
    return 0;
}

int main(int argc, char **argv)
{
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--ambient") == 0) {
            /* shift --ambient out; argv[1] becomes the VAB path */
            for (int j = i; j + 1 < argc; j++) argv[j] = argv[j + 1];
            argc--;
            return run_ambient(argc, argv);
        }
        if (strcmp(argv[i], "--finite") == 0) {
            for (int j = i; j + 1 < argc; j++) argv[j] = argv[j + 1];
            argc--;
            return run_kdt_finite(argc, argv);
        }
        if (strcmp(argv[i], "--capoff") == 0) {
            for (int j = i; j + 1 < argc; j++) argv[j] = argv[j + 1];
            argc--;
            return run_kdt_capoff(argc, argv);
        }
    }
    if (argc < 4) {
        fprintf(stderr, "usage: %s <file.KDT> <file.VAB> <seconds> [out.wav] [out.log] [--set N] [--layers M] [--authored]\n"
                        "  --set N     channel-set row 0..40 (default: auto from KDT filename; 0 = none)\n"
                        "  --layers M  layer enable mask, bit0..6 = layers 1..7 (default 0x7F = all on)\n"
                        "  --authored  raw authored playback (no layer volume overrides)\n"
                        "  --capoff    loop-on stream cut at <seconds> with a key-off + release tail\n"
                        "  --ambient ... [--loopon] [--capoff N] standalone-VAB variants\n", argv[0]);
        return 1;
    }
    const char *kdt_path = argv[1], *vab_path = argv[2];
    double seconds = atof(argv[3]);
    const char *wav_path = argc > 4 && argv[4][0] != '-' ? argv[4] : "ref_out.wav";
    const char *log_path = (argc > 5 && argv[5][0] != '-') ? argv[5] : NULL;

    int layer_set = -1;   /* -1 = auto-detect from filename */
    u32 layer_mask = 0x7F; /* layers 1..7 enabled */
    int authored_mode = 0;
    for (int i = 4; i < argc; i++) {
        if (strcmp(argv[i], "--set") == 0 && i + 1 < argc) layer_set = atoi(argv[++i]);
        else if (strcmp(argv[i], "--layers") == 0 && i + 1 < argc) layer_mask = (u32)strtoul(argv[++i], NULL, 0);
        else if (strcmp(argv[i], "--authored") == 0 || getenv("AUTHORED_MODE")) authored_mode = 1;
    }
    if (layer_set < 0) layer_set = detect_song_set(kdt_path);
    if (layer_set > 40) layer_set = 0;
    const u8 *layer_row = layer_set ? g_layer_rows[layer_set] : NULL;

    size_t kdt_size, vab_size;
    u8 *kdt = read_file(kdt_path, &kdt_size);
    u8 *vab = read_file(vab_path, &vab_size);

    sh_spu_init(&g_spu);
    /* SPU control state per game boot: enabled, unmuted, no IRQs, no PMON/noise. */
    g_spu.cnt_enable = 1;
    g_spu.cnt_mute_n = 1;

    FILE *logf = log_path ? fopen(log_path, "w") : NULL;

    /* ===== SD_Init() ===== */
    SdInit();
    SdSetTickMode(1);
    SdSetStereo();
    SdSetReservedVoice(24);
    SdStart();
    SdSetTableSize(NULL, 16, 3);

    /* ===== SD_InitStruct() ===== */
    SdSetAutoKeyOffMode(0);
    SdUtSetReverbType(1);
    SpuClearReverbWorkArea(1);
    SdUtReverbOn();
    SpuSetTransferMode(0);
    SdUtSetReverbDepth(20, 20);
    /* Sd_SetReverbEnable(0) is CD-audio reverb (serial attr) — no SPU effect for BGM. */
    /* SdSetMVol(127,127) — Q7_CLAMPED(1.0) = 127 */
    SdSetMVol(127, 127);

    /* ===== BGM load ===== */
    VabHdr *vh = (VabHdr *)vab;
    s32 vab_id = SdVabOpenHeadSticky(vab, 3, BGM_VAB_SPU_ADDR);
    if (vab_id < 0) { fprintf(stderr, "SdVabOpenHeadSticky failed\n"); return 1; }
    u32 vh_size = 0xA20 + (u32)vh->ps * 0x200;
    s32 tr = SdVabTransBody(vab + vh_size, vab_id);
    if (tr < 0) { fprintf(stderr, "SdVabTransBody failed\n"); return 1; }

    s16 seq = SdSeqOpen((s32 *)kdt, 3);
    if (seq < 0) { fprintf(stderr, "SdSeqOpen failed\n"); return 1; }

    /* ===== play (func_80046A70 equivalent) ===== */
    SdSeqPlay(0, 1, 0);
    /* Sd_BgmVolumeSet(40,40) → SdSeqSetVol(0, (40*128)>>7, (40*128)>>7) = (40,40):
     retail-default globals 128 (KCET-logo Settings_RestoreDefaults; agent D D1) */
    SdSeqSetVol(0, (40 * 128) >> 7, (40 * 128) >> 7);

    /* ===== run the RCNT2 timeline ===== */
    s64 end_time = (s64)(seconds * 33868800.0);
    s64 next_tick_time = SYSCLK_PER_SEQ_TICK; /* tick n at (n+1)*58624 */
    u32 tick_n = 0;
    s32 timer_sync = 0;

    while (next_tick_time <= end_time) {
        g_spu.sim_time = next_tick_time;

        /* smf_timer() body (sd_interrupt_start_flag true, sd_int_flag false) */
        /* sd_int_flag2 handling elided (single-threaded) */
        g_cur_tick = tick_n;
        midi_smf_main();

        /* Game BGM layer model (sd_call.c Sd_MidiChannelsVolumeSet semantics):
         * steady state, asserted every tick from tick 10 (after the song's own
         * start-of-song CC7 events; in-game the layer engine re-asserts every
         * game frame, so any song CC7 is overridden within one frame).
         * - layer-0 channels: NEVER overridden (authored CC7 applies).
         * - layer v (1..7) channels: CC7=127 when enabled, 0 when disabled. */
        if (layer_row && !authored_mode && tick_n >= 10) {
            for (int ch = 0; ch < 16; ch++) {
                u8 v = layer_row[ch];
                if (v == 0) continue;
                SdSetMidiVol(0, ch, (layer_mask >> (v - 1)) & 1 ? 127 : 0);
            }
        }
        if (timer_sync >= 11) {
            midi_vsync();
            SdAutoKeyOffCheck();
            timer_sync = 0;
        }
        timer_sync++;

        if (getenv("DBG_TICKS") && (tick_n % 100 == 0)) {
            for (int t = 0; t < 4; t++) {
                SMF *tr = &smf_song[0].tracks_0[t];
                printf("[DBG] tick %u tr%d: eof=%d loc=%02x delta=%d t14=%d t2=%d ch=%02x\n",
                    tick_n, t, tr->mf_eof_flag_20, tr->mf_data_loc_0,
                    tr->mf_delta_time_1C, tr->mf_tempo_14, tr->mf_tempo2_16, tr->midi_ch_27);
            }
        }
        tick_n++;
        next_tick_time = (s64)(tick_n + 1) * SYSCLK_PER_SEQ_TICK;
    }
    /* VOLTRACE: dump voice details at a specific sample count */
    {
        s64 at = 216;
        extern int g_voltrace_done;
        (void)at; (void)g_voltrace_done;
    }
    g_spu.sim_time = end_time;
    sh_spu_advance_to(&g_spu, end_time);

    size_t pcm_len;
    s16 *pcm = sh_spu_release_output(&g_spu, &pcm_len);
    write_wav(wav_path, pcm, pcm_len / 2);
    printf("wrote %s: %zu frames (%.3f s)\n", wav_path, pcm_len / 2, (double)(pcm_len / 2) / 44100.0);
    printf("seq status: %d beats: %u\n", SdGetSeqPlayStatus(0), SdGetSeqBeat(0));

    if (logf) {
        fprintf(logf, "# kdt=%s vab=%s ticks=%u\n", kdt_path, vab_path, tick_n);
        fclose(logf);
    }
    return 0;
}
