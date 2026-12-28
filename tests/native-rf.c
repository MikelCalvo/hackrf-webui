// Exercise the real DSP and telemetry without initialising USB hardware.
#define main hackrf_cli_main
#include "../native/hackrf_audio_stream.c"
#undef main
#include <assert.h>
int main(int argc, char **argv) {
    const int offset = argc == 2 ? atoi(argv[1]) : 0;
    stream_state_t s = {0};
    s.mode = DEMOD_WFM;
    s.sample_rate = 2000000;
    s.freq_hz = 99900000;
    s.audio_rate = 50000;
    s.audio_gain = 1;
    s.mute_audio = true;
    s.report_interval_samples = 500;
    assert(configure_mode(&s) == 0);
    for (int n = 0; n < 42000; ++n) {
        double phase = 2.0 * M_PI * n * (offset - 250000.0) / s.sample_rate;
        process_iq_sample(&s, n == 8000 ? INT8_MIN : (int8_t)round(32 * cos(phase)),
                           n == 12000 ? INT8_MAX : (int8_t)round(32 * sin(phase)));
    }
    // The WFM demodulator consumes an initial IQ reference before reporting.
    assert(s.report_iq_pairs == 1996 && s.report_rail_hits == 0);
    cleanup_state(&s);
    return 0;
}
