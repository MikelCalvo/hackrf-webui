// Synthetic FM multiplex -> signed HackRF IQ -> production callback. No USB.
#ifndef RDS_FEED_ONLY
#define main hackrf_cli_main
#include "../native/hackrf_audio_stream.c"
#undef main
#endif
#include <assert.h>

// Fixed on-air MSB-first words, including ten check bits and block offsets.
// 0A, 0B (C' repeats PI), 2A, 2B and 0A from a different programme.
static const uint32_t groups[][4] = {
    {0x3848d13, 0x128041, 0x3840bf9, 0x10508ca},
    {0x3848d13, 0x3286a1, 0x3848ebf, 0x10d115d},
    {0x3848d13, 0x9283ee, 0x14d3f42, 0x1391f63},
    {0x3848d13, 0xb280b7, 0x3848ebf, 0x10508ca},
    {0x3bc2634, 0x128041, 0x384008b, 0x149616b},
};

static void feed_offset(stream_state_t *s, int source, double ppm, double seconds, double offset_hz)
{
    static uint8_t bytes[262144];
    const int chunk = source == 5 ? (int)sizeof(bytes) : 32768;
    hackrf_transfer transfer = {.rx_ctx=s, .buffer=bytes, .buffer_length=sizeof(bytes)};
    double phase = 0.41, sign = -1;
    int prev = -1;
    int total = (int)round(seconds * s->sample_rate);
    for (int n = 0, pos = 0; n < total; ++n) {
        double t = (n + 113.0) * (1.0 + ppm / 1e6) / s->sample_rate;
        double clock = t * 1187.5;
        int bit = (int)clock;
        if (bit != prev) {
            int block = bit / 26 % 4;
            int group = source == 1 ? 4 : bit / 104 % 4;
            uint32_t word = groups[group][block];
            // Corrupt every group: single bit errors in each block, or the
            // wrong C/C' offset despite otherwise valid block checkwords.
            if (source == 2 && group == block) word ^= 1U << 8;
            if (source == 3 && block == 2) word ^= 0x168 ^ 0x350;
            if ((word >> (25 - bit % 26)) & 1) sign = -sign;
            prev = bit;
        }
        const double pilot = 2 * M_PI * 19000 * t;
        const double rds = source == 4 ? 0 : 2400 * sign * sin(2 * M_PI * clock) * cos(3 * pilot + 1.31);
        // Include mono audio, pilot, L-R energy near the channel edge and
        // a strong unmodulated neighbour at 67 kHz, not an isolated tone.
        double hz = -250000 + offset_hz + 37000 * sin(2 * M_PI * 777 * t) + 6500 * sin(pilot)
            + 10000 * sin(2 * M_PI * 14500 * t) * cos(2 * pilot) + 1700 * sin(2 * M_PI * 67000 * t) + rds;
        phase = remainder(phase + 2 * M_PI * hz / s->sample_rate, 2 * M_PI);
        bytes[pos++] = (uint8_t)(int8_t)round(80 * cos(phase));
        bytes[pos++] = (uint8_t)(int8_t)round(80 * sin(phase));
        if (pos == chunk || n + 1 == total) {
            transfer.valid_length = pos;
            assert(rx_callback(&transfer) == 0);
            pos = 0;
        }
    }
}

static void feed(stream_state_t *s, int source, double ppm, double seconds)
{
    feed_offset(s, source, ppm, seconds, 0);
}

#ifndef RDS_FEED_ONLY
int main(int argc, char **argv)
{
    const bool audio_only = argc == 2 && !strcmp(argv[1], "audio-only");
    stream_state_t s = {0};
    s.mode = DEMOD_WFM;
    s.freq_hz = 99900000;
    s.audio_gain = 1;
    s.report_interval_samples = audio_only ? 0 : 1000000;
    s.queue_depth = 4;
    assert(configure_mode(&s) == 0);
    if (argc == 3 && !strcmp(argv[1], "offset")) {
        s.freq_hz = 100040000;
        s.report_interval_samples = 10000; // 200 ms, as in the live receiver
        s.mute_audio = true;
        feed_offset(&s, 0, 0, 2.45, atoi(argv[2]));
        cleanup_state(&s);
        return 0;
    }
    fprintf(stderr, "@origin\n");
    feed(&s, 0, 62, 0.86);
    fprintf(stderr, "@seek\n");
    atomic_store(&s.wfm_epoch, 1);
    s.freq_hz = 100500000;
    feed(&s, 0, 0, 0.36);
    fprintf(stderr, "@listen\n");
    atomic_store(&s.wfm_epoch, 2);
    feed(&s, 1, -48, 0.47);
    fprintf(stderr, "@invalid\n");
    feed(&s, 2, 0, 0.56);
    feed(&s, 3, 0, 0.55);
    feed(&s, 4, 0, 0.29);
    // A normal tune changes the RDS generation without toggling the PCM
    // seek fence. Model four full USB buffers queued from the old station.
    fprintf(stderr, "@direct\n");
    s.rds_generation = 2;
    s.freq_hz = 88000000;
    feed(&s, 5, 0, 4 * 131072.0 / 2000000);
    assert(!s.rds_enabled);
    feed(&s, 1, 0, 0.4);
    cleanup_state(&s);
    return 0;
}
#endif
