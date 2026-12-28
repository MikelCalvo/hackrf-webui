// Narrowband RDS observer for the 500 kHz discriminator output of WFM.
// This is *before* the 15 kHz audio filter. Nothing here feeds the audio path.
#ifndef HACKRF_FM_RDS_H
#define HACKRF_FM_RDS_H

#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

#define RDS_PHASES 16
#define RDS_TAPS 49
#define RDS_DECIMATION 25

typedef struct { double i, q; } rds_iq_t;

typedef struct {
    rds_iq_t previous;
    uint32_t word[4];
    unsigned int bits;
} rds_lane_t;

typedef struct {
    unsigned int mixer, position, decimation, sample, phase, hold;
    rds_iq_t sums[3], history[3][RDS_DECIMATION];
    rds_iq_t baseband[RDS_TAPS];
    rds_iq_t filtered, pulse[RDS_PHASES];
    rds_lane_t lanes[RDS_PHASES];
} rds_state_t;

typedef struct {
    rds_iq_t carrier[500];
    double lowpass[RDS_TAPS];
    double biphase[RDS_PHASES];
    rds_state_t state;
} rds_decoder_t;

static void rds_init(rds_decoder_t *r)
{
    // Exactly 57 carrier cycles in 500 MPX samples. Phase is immaterial
    // because differential decisions use both quadratures.
    for (int n = 0; n < 500; ++n) {
        double angle = 2 * M_PI * 57 * n / 500;
        r->carrier[n] = (rds_iq_t){ cos(angle), -sin(angle) };
    }
    for (int n = 0; n < RDS_TAPS; ++n) {
        int k = n - RDS_TAPS / 2;
        double b = 2 * M_PI * 2200 / 20000;
        double win = 0.5 - 0.5 * cos(2 * M_PI * n / (RDS_TAPS - 1));
        r->lowpass[n] = win * (k == 0 ? b : sin(b * k) / k) / M_PI;
    }
    for (int n = 0; n < RDS_PHASES; ++n) {
        r->biphase[n] = sin(2 * M_PI * (n + 0.5) / RDS_PHASES);
    }
}

// A block contains 16 information bits followed by the ten-bit checkword.
// The generator x^10 + x^8 + x^7 + x^5 + x^4 + x^3 + 1 leaves the offset
// word for a received block. Do not repair or guess incomplete groups.
static uint32_t rds_remainder(uint32_t value)
{
    for (int n = 15; n >= 0; --n) {
        if (value & (1U << (n + 10))) value ^= 0x5B9U << n;
    }
    return value;
}

static bool rds_group(rds_lane_t *lane, rds_iq_t symbol, uint16_t blocks[4])
{
    // A DBPSK sign change encodes one, even with an inverted subcarrier.
    bool bit = lane->previous.i * symbol.i + lane->previous.q * symbol.q < 0;
    lane->previous = symbol;
    uint32_t *w = lane->word;
    for (int i = 0; i < 4; ++i) {
        uint32_t next = i == 3 ? (uint32_t)bit : w[i + 1] >> 25;
        w[i] = ((w[i] << 1) | next) & 0x3FFFFFFU;
    }
    // The decimator and FIR initially contain zeroes. Ignore the first
    // four comparisons (filter fill plus a preceding complete bit).
    if (lane->bits < 104 + 3) { lane->bits++; return false; }
    if (rds_remainder(w[3]) != 0x1B4 || rds_remainder(w[0]) != 0x0FC ||
        rds_remainder(w[1]) != 0x198) return false;
    bool version_b = (w[1] >> 10) & 0x0800;
    if (rds_remainder(w[2]) != (version_b ? 0x350U : 0x168U)) return false;
    for (int i = 0; i < 4; ++i) blocks[i] = (uint16_t)(w[i] >> 10);
    return true;
}

static bool rds_symbol(rds_decoder_t *r, rds_iq_t point, uint16_t blocks[4])
{
    rds_state_t *s = &r->state;
    // 19 kHz / 1187.5 bit/s = 16 samples/bit. Try all 16 clock offsets
    // concurrently and let the four independent checkwords acquire timing.
    // This also tolerates slow clock drift and a missing stereo pilot.
    unsigned int phase = s->phase;
    s->pulse[phase] = point;
    s->phase = (phase + 1) % RDS_PHASES;
    rds_iq_t symbol = {0};
    for (int n = 0; n < RDS_PHASES; ++n) {
        rds_iq_t v = s->pulse[(s->phase + n) % RDS_PHASES];
        symbol.i += v.i * r->biphase[n];
        symbol.q += v.q * r->biphase[n];
    }
    if (s->hold) s->hold--;
    if (!rds_group(&s->lanes[phase], symbol, blocks) || s->hold) return false;
    // Several phases can recover one group. Suppress neighbours, not a
    // repeated group one full (104 bit) period later.
    s->hold = 2 * RDS_PHASES;
    return true;
}

static bool rds_sample(rds_decoder_t *r, double mpx, uint16_t blocks[4])
{
    rds_state_t *s = &r->state;
    rds_iq_t c = r->carrier[s->mixer];
    s->mixer = (s->mixer + 1) % 500;
    rds_iq_t x = {mpx * c.i, mpx * c.q};
    // Three 25-sample boxcars before downsampling to 20 kHz. A bounded
    // sliding sum avoids the long-run growth of a free-running integrator.
    for (int n = 0; n < 3; ++n) {
        rds_iq_t *old = &s->history[n][s->decimation];
        s->sums[n].i += x.i - old->i;
        s->sums[n].q += x.q - old->q;
        *old = x;
        x = s->sums[n];
    }
    if (++s->decimation != RDS_DECIMATION) return false;
    s->decimation = 0;
    // Reject the stereo difference channel (nearest edge 4 kHz away).
    s->baseband[s->position] = x;
    s->position = (s->position + 1) % RDS_TAPS;
    rds_iq_t y = {0};
    for (int n = 0; n < RDS_TAPS; ++n) {
        rds_iq_t v = s->baseband[(s->position + n) % RDS_TAPS];
        y.i += v.i * r->lowpass[n];
        y.q += v.q * r->lowpass[n];
    }
    // Linear resampling at an exact 19/20 ratio.
    rds_iq_t last = s->filtered;
    s->filtered = y;
    if (++s->sample == 20) { s->sample = 0; return false; }
    double t = (double)s->sample / 19;
    rds_iq_t point = {last.i + t * (y.i - last.i), last.q + t * (y.q - last.q)};
    return rds_symbol(r, point, blocks);
}

#endif
