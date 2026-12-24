/* vab_main.c — standalone VAB (no KDT) ambient playback reference harness.
 *
 * Replicates the retail game's AMBIENT VAB path EXACTLY (silent-hill-decomp):
 *
 *   SD_Init:      SdInit(); SdSetTickMode(1); SdSetStereo(); SdSetReservedVoice(24);
 *                 SdStart(); SdSetTableSize(...);
 *   SD_InitStruct: SdSetAutoKeyOffMode(0); SdUtSetReverbType(1);
 *                 SpuClearReverbWorkArea(1); SdUtReverbOn(); SpuSetTransferMode(0);
 *                 SdUtSetReverbDepth(20,20); SdSetMVol(127,127);
 *   Ambient load (sd_call.c Sd_VabLoad, task 170..204):
 *                 SdVabOpenHeadSticky(vab, 2, 0x27630);   // bank 2 @ D_800A9FDC[2]
 *                 SdVabTransBody(vab + vhSize, 2);
 *                 if (depth != 20) Sd_SetReverbDepth(depth);
 *                 // depth = g_Sd_ReverbDepths[task-170] (table below, by file stem)
 *   Trigger (sd_call.c Sd_SfxPlay full-volume path, as the door SFX / room
 *   scripts use): SdUtKeyOnV(voice, 2, prog, tone, note, 0, 127, 127)
 *                 // note = clamp(center, min, max) — always in the tone's range
 *   Then ticks:   RCNT2 @ 577.8704 Hz → midi_smf_main() each tick,
 *                 midi_vsync()+SdAutoKeyOffCheck() every 12th tick
 *                 (SdSetAutoKeyOffMode(0): force-kill OFF_ENV_OFF voices).
 *
 * Modes:
 *   room  — key on ONLY the tones whose VAG contains an internal infinite
 *           audible loop (the sustained drones a room actually leaves running;
 *           e.g. MAP302.VAB: VAG 9 via p0/t12 and VAG 12 via p0/t4 — VAG 12 is
 *           what the room's Sfx_Unk1523 script triggers). Falls back to `bank`
 *           when the VAB has no looping VAGs.
 *   bank  — key on every non-empty, non-silent (vol>0) tone in bank order.
 *           Voices are 0..23; beyond that the key-on is dropped exactly as the
 *           game drops it when no voice is free.
 *
 * Output: 16-bit stereo WAV @ 44100 Hz + a key-on log on stdout.
 */
#include "sh_spu.h"
#include "psyq/libspu.h"
#include "psyq/libsnd.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "bodyprog/libsd/libsd.h"

ShSpu g_spu;

/* game-side hooks (retail: nullsub / audio-idx bookkeeping only) */
static u16 g_audio_playing_idx[24];
void func_800485B0(s16 a, u8 b, u8 c, s16 d, s16 e) { (void)a;(void)b;(void)c;(void)d;(void)e; }
void func_800485B8(s32 a, u8 b, u32 c) { (void)a;(void)b;(void)c; }
void func_800485C0(s32 idx) { if (idx >= 0 && idx < 24) g_audio_playing_idx[idx] = 0; }

#define SYSCLK_PER_SEQ_TICK 58624      /* 7328 * 8 */
#define AMBIENT_VAB_SPU_ADDR 0x27630   /* D_800A9FDC[AudioType_Ambient=2] */

/* ---- ambient reverb depths (VERBATIM game data) ----
 * Derived: g_AmbienceTaskLoad (song_control.c) maps ambienceIdx -> SD task
 * (170..204); task -> g_AudioData[task-160] (audio_data.*.inc) -> file stem;
 * depth = g_Sd_ReverbDepths[task-170] (sd_dat.c). Files outside the ambient
 * task range (FIRST.VAB=162, COATION.VAB=161) and any unknown file keep the
 * boot depth 20 (SD_InitStruct). */
static const struct { const char *stem; u8 depth; } g_ambient_reverb[] = {
    { "MEP000", 20 }, { "MAP001", 10 }, { "MEP100", 40 }, { "MEP101", 40 },
    { "MEP102", 60 }, { "MEP103", 60 }, { "MAP105", 60 }, { "MAP106", 20 },
    { "MAP200", 20 }, { "MAP201", 20 }, { "MAP300", 40 }, { "MAP301", 40 },
    { "MAP302", 60 }, { "MAP303", 60 }, { "MAP304", 60 }, { "MAP305", 60 },
    { "MAP306", 40 }, { "MAP401", 20 }, { "MAP402", 20 }, { "MAP403", 60 },
    { "MAP405", 60 }, { "MAP500", 20 }, { "MAP501", 120 }, { "MEP502", 10 },
    { "MAP503", 20 }, { "MAP600", 60 }, { "MAP601", 20 }, { "MAP602", 20 },
    { "MAP603", 120 }, { "MEP604", 20 }, { "MAP700", 20 }, { "MAP701", 40 },
    { "MAP702", 40 }, { "MAP703", 40 }, { "MAP001_2", 20 },
    /* FIRST.VAB (ambienceIdx 1, task 162) and COATION.VAB (task 161) are
     * loaded through Sd_VabLoad but OUTSIDE the 170..204 depth range: the
     * game never changes the reverb depth for them (stays 20). */
    { "FIRST", 20 }, { "COATION", 20 },
};

static u8 ambient_reverb_depth(const char *path)
{
    const char *base = strrchr(path, '/');
    base = base ? base + 1 : path;
    char stem[32];
    size_t n = 0;
    /* uppercase stem without extension */
    while (base[n] && base[n] != '.' && n < sizeof(stem) - 1) {
        char c = base[n];
        if (c >= 'a' && c <= 'z') c -= 32;
        stem[n] = c;
        n++;
    }
    stem[n] = 0;
    for (size_t i = 0; i < sizeof(g_ambient_reverb) / sizeof(g_ambient_reverb[0]); i++)
        if (strcmp(stem, g_ambient_reverb[i].stem) == 0)
            return g_ambient_reverb[i].depth;
    return 20; /* SD_InitStruct boot depth */
}

/* ---- VAB parsing (libsd layout: VabHdr | ProgAtr[128] | VagAtr[ps*16] |
 *      u16 sizes[256] | body) — vhSize = 0xA20 + ps*0x200 (SdVabOpenHeadSticky) ---- */
typedef struct {
    int prog, tone, vag;
    int note;        /* clamp(center, min, max) */
    int looping;     /* VAG has an internal infinite audible loop */
} KeyOn;

/* Does the VAG at body[offset] (nbytes long) loop forever once keyed on?
 * SPU-ADPCM block flags (swanstation semantics, verified by the port):
 *   bit2 (0x04): loop START  — repeat address = this block
 *   bit0 (0x01): loop END    — jump to repeat address (libsd sets repeat =
 *                              sample start at key-on via loop_addr = addr)
 *   bit1 (0x02): with loop_end: keep sounding (no force-off) -> audible loop
 * The FIRST block with flag&1 decides: with bit1 -> infinite audible loop,
 * without -> force-off (one-shot). */
static int vag_loops(const u8 *body, long offset, int nbytes)
{
    int nblk = nbytes / 16;
    for (int b = 0; b < nblk; b++) {
        u8 flags = body[offset + b * 16 + 1] & 7;
        if (flags & 1) return (flags & 2) != 0;
    }
    return 0; /* no loop end marker: plays into whatever follows (treat as one-shot) */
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

int main(int argc, char **argv)
{
    if (argc < 3) {
        fprintf(stderr, "usage: %s <file.VAB> <seconds> [out.wav] [--mode room|bank] [--reverb N]\n"
                        "  --mode room  key on only internally-looping tones (the room drones)\n"
                        "  --mode bank  key on every non-empty audible tone (24-voice limit)\n", argv[0]);
        return 1;
    }
    const char *vab_path = argv[1];
    double seconds = atof(argv[2]);
    const char *wav_path = "ref_vab.wav";
    const char *mode = "room";
    int reverb_override = -1;
    for (int i = 3; i < argc; i++) {
        if (strcmp(argv[i], "--mode") == 0 && i + 1 < argc) mode = argv[++i];
        else if (strcmp(argv[i], "--reverb") == 0 && i + 1 < argc) reverb_override = atoi(argv[++i]);
        else if (argv[i][0] != '-') wav_path = argv[i];
    }

    size_t vab_size;
    u8 *vab = read_file(vab_path, &vab_size);

    /* ---- parse the bank (game struct view) ---- */
    VabHdr *vh = (VabHdr *)vab;
    if (vab[0] != 0x70) { fprintf(stderr, "not a VAB file\n"); return 1; }
    int ps = vh->ps;
    int vs = vh->vs;
    long vh_size = 0xA20 + (long)ps * 0x200;
    if ((size_t)vh_size > vab_size) { fprintf(stderr, "VAB header larger than file\n"); return 1; }
    const u8 *body = vab + vh_size;
    const u8 *sizes = vab + 0x820 + (long)ps * 0x200; /* u16[256], 8-byte units */
    /* ProgAtr[128] at 0x20; VagAtr[ps*16] at 0x820 (libsd SD_VAB_H layout) */

    /* classify VAGs (1..vs): offset in body + loop flag */
    long *vag_off = calloc(vs + 2, sizeof(long));
    int *vag_loop = calloc(vs + 2, sizeof(int));
    long off = 0;
    for (int i = 1; i <= vs; i++) {
        int nbytes = ((int)sizes[(i - 1) * 2] | ((int)sizes[(i - 1) * 2 + 1] << 8)) * 8;
        vag_off[i] = off;
        if (off + nbytes <= (long)(vab_size - vh_size))
            vag_loop[i] = vag_loops(body, off, nbytes);
        off += nbytes;
    }

    /* build the key-on list */
    KeyOn list[256];
    int nlist = 0;
    int want_loop_only = strcmp(mode, "room") == 0;
    for (int prog = 0; prog < 16; prog++) {
        const u8 *pa = vab + 0x20 + prog * 16;
        int ptones = pa[0];
        if (ptones == 0) continue;
        for (int tone = 0; tone < 16; tone++) {
            const u8 *va = vab + 0x820 + (long)(prog * 16 + tone) * 32;
            int vag = va[22] | (va[23] << 8);
            int vol = va[2];
            if (vag == 0 || vol == 0) continue;      /* empty / silent tone */
            if (vag > vs) continue;                  /* out of range */
            if (want_loop_only && !vag_loop[vag]) continue;
            int center = va[4], mn = va[6], mx = va[7];
            int note = center < mn ? mn : (center > mx ? mx : center);
            list[nlist].prog = prog;
            list[nlist].tone = tone;
            list[nlist].vag = vag;
            list[nlist].note = note;
            list[nlist].looping = vag_loop[vag];
            nlist++;
        }
    }
    if (nlist == 0 && want_loop_only) {
        /* no looping tones: fall back to the full bank (a one-shot-only bank) */
        for (int prog = 0; prog < 16; prog++) {
            const u8 *pa = vab + 0x20 + prog * 16;
            if (pa[0] == 0) continue;
            for (int tone = 0; tone < 16; tone++) {
                const u8 *va = vab + 0x820 + (long)(prog * 16 + tone) * 32;
                int vag = va[22] | (va[23] << 8);
                int vol = va[2];
                if (vag == 0 || vol == 0 || vag > vs) continue;
                int center = va[4], mn = va[6], mx = va[7];
                int note = center < mn ? mn : (center > mx ? mx : center);
                list[nlist].prog = prog; list[nlist].tone = tone; list[nlist].vag = vag;
                list[nlist].note = note; list[nlist].looping = vag_loop[vag];
                nlist++;
            }
        }
    }

    /* ---- boot the audio system exactly as the game does ---- */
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
    SdUtSetReverbDepth(20, 20);   /* SD_InitStruct */
    SdSetMVol(127, 127);

    /* ---- ambient load: bank 2 at the game's fixed SPU address ---- */
    s32 vab_id = SdVabOpenHeadSticky(vab, 2, AMBIENT_VAB_SPU_ADDR);
    if (vab_id < 0) { fprintf(stderr, "SdVabOpenHeadSticky failed\n"); return 1; }
    s32 tr = SdVabTransBody(vab + vh_size, vab_id);
    if (tr < 0) { fprintf(stderr, "SdVabTransBody failed\n"); return 1; }

    /* reverb depth: the ambient task sets it when it differs from the current
     * (sd_call.c Sd_VabLoad AudioLoadState_Reset) */
    {
        int depth = reverb_override >= 0 ? reverb_override : ambient_reverb_depth(vab_path);
        if (depth != 20) SdUtSetReverbDepth(depth, depth);   /* Sd_SetReverbDepth */
        printf("reverb depth: %d\n", depth);
    }

    /* ---- key-ons at t=0 (Sd_SfxPlay full-volume chain: vol arg 0 -> 127/127) ---- */
    int keyed = 0;
    for (int i = 0; i < nlist; i++) {
        if (keyed >= 24) { printf("drop p%d/t%d (no free voice)\n", list[i].prog, list[i].tone); continue; }
        s16 r = SdUtKeyOnV((s16)keyed, 2, (s16)list[i].prog, (s16)list[i].tone,
                           (s16)list[i].note, 0, 127, 127);
        printf("keyon voice=%d prog=%d tone=%d vag=%d note=%d %s -> %d\n",
               keyed, list[i].prog, list[i].tone, list[i].vag, list[i].note,
               list[i].looping ? "loop" : "oneshot", r);
        keyed++;
    }
    printf("mode=%s keyed=%d dropped=%d\n", mode, keyed, nlist - keyed);

    /* ---- run the RCNT2 timeline (as the game's interrupt always does) ---- */
    s64 end_time = (s64)(seconds * 33868800.0);
    s64 next_tick_time = SYSCLK_PER_SEQ_TICK;
    u32 tick_n = 0;
    s32 timer_sync = 0;
    while (next_tick_time <= end_time) {
        g_spu.sim_time = next_tick_time;
        midi_smf_main();          /* no sequence open: driver no-ops */
        if (timer_sync >= 11) {
            midi_vsync();
            SdAutoKeyOffCheck();
            timer_sync = 0;
        }
        timer_sync++;
        tick_n++;
        next_tick_time = (s64)(tick_n + 1) * SYSCLK_PER_SEQ_TICK;
    }
    g_spu.sim_time = end_time;
    sh_spu_advance_to(&g_spu, end_time);

    size_t pcm_len;
    s16 *pcm = sh_spu_release_output(&g_spu, &pcm_len);
    write_wav(wav_path, pcm, pcm_len / 2);
    printf("wrote %s: %zu frames (%.3f s)\n", wav_path, pcm_len / 2, (double)(pcm_len / 2) / 44100.0);
    return 0;
}
