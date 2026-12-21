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
#ifdef HARNESS_DEBUG
void func_800485B0(s16 a, u8 b, u8 c, s16 d, s16 e) { printf("[DBG] note_on vo=%d note=%d ch=%d volL=%d volR=%d\n", a, b, c, d, e); }
void func_800485B8(s32 a, u8 b, u32 c) { printf("[DBG] midi_info type=%d ch=%d val=%d\n", a, b, c); }
#else
void func_800485B0(s16 a, u8 b, u8 c, s16 d, s16 e) { (void)a;(void)b;(void)c;(void)d;(void)e; }
void func_800485B8(s32 a, u8 b, u32 c) { (void)a;(void)b;(void)c; }
#endif
void func_800485C0(s32 idx) { if (idx >= 0 && idx < 24) g_audio_playing_idx[idx] = 0; }

#define SYSCLK_PER_SEQ_TICK 58624      /* 7328 * 8 */
#define SYSCLK_PER_SAMPLE   768
#define BGM_VAB_SPU_ADDR    0x58F50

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

int main(int argc, char **argv)
{
    if (argc < 4) {
        fprintf(stderr, "usage: %s <file.KDT> <file.VAB> <seconds> [out.wav] [out.log]\n", argv[0]);
        return 1;
    }
    const char *kdt_path = argv[1], *vab_path = argv[2];
    double seconds = atof(argv[3]);
    const char *wav_path = argc > 4 ? argv[4] : "ref_out.wav";
    const char *log_path = argc > 5 ? argv[5] : NULL;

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
    /* Sd_BgmVolumeSet(40,40) → SdSeqSetVol(0, (40*127)>>7, (40*127)>>7) = (39,39) */
    SdSeqSetVol(0, (40 * 127) >> 7, (40 * 127) >> 7);

    /* ===== run the RCNT2 timeline ===== */
    s64 end_time = (s64)(seconds * 33868800.0);
    s64 next_tick_time = SYSCLK_PER_SEQ_TICK; /* tick n at (n+1)*58624 */
    u32 tick_n = 0;
    s32 timer_sync = 0;

    while (next_tick_time <= end_time) {
        g_spu.sim_time = next_tick_time;

        /* smf_timer() body (sd_interrupt_start_flag true, sd_int_flag false) */
        /* sd_int_flag2 handling elided (single-threaded) */
        midi_smf_main();

        /* Layer volumes: the game's BGM layer engine (bgm_update.c) overrides channel
         * volumes via SdSetMidiVol every frame; songs only author CC7 at song start.
         * Harness convention (documented): apply "all layers on" (127) at tick 10,
         * i.e. ~17ms after start — after the song's initial CC7 events. */
        if (tick_n == 10 && !getenv("AUTHORED_MODE")) {
            for (int ch = 0; ch < 16; ch++)
                SdSetMidiVol(0, ch, 127);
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
