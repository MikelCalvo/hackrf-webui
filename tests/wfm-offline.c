// Run the actual CLI, command loop and DSP with a deterministic input instead
// of libhackrf. This test binary is deliberately linked WITHOUT -lhackrf.
#include "../native/hackrf_audio_stream.c"

static hackrf_sample_block_cb_fn callback;
static void* context;
static uint64_t center;
static int remaining;

int hackrf_init(void) { return 0; }
int hackrf_exit(void) { return 0; }
int hackrf_open(hackrf_device** dev) { *dev = (hackrf_device*)&center; return 0; }
int hackrf_close(hackrf_device* dev) { return 0; }
int hackrf_stop_rx(hackrf_device* dev) { return 0; }
int hackrf_set_sample_rate(hackrf_device* dev, double rate) { return 0; }
int hackrf_set_baseband_filter_bandwidth(hackrf_device* dev, uint32_t rate) { return 0; }
uint32_t hackrf_compute_baseband_filter_bw(uint32_t rate) { return rate; }
int hackrf_set_amp_enable(hackrf_device* dev, uint8_t enabled) { return 0; }
int hackrf_set_lna_gain(hackrf_device* dev, uint32_t gain) { return 0; }
int hackrf_set_vga_gain(hackrf_device* dev, uint32_t gain) { return 0; }
const char* hackrf_error_name(enum hackrf_error code) { return "fixture"; }
uint32_t hackrf_get_transfer_queue_depth(hackrf_device* dev) { return 4; }
int hackrf_start_rx(hackrf_device* dev, hackrf_sample_block_cb_fn cb, void* ctx) {
    callback = cb;
    context = ctx;
    return 0;
}
int hackrf_set_freq(hackrf_device* dev, uint64_t hz) {
    const char* reject = getenv("REJECT_PROBE");
    if (hz == 101350000 && reject && *reject == '1') return HACKRF_ERROR_OTHER;
    remaining = (center == 101350000 || center == 100750000) ? 4 : 0;
    center = hz;
    return 0;
}

#ifdef RDS_SURVEY_TEST
#define RDS_FEED_ONLY
#include "native-rds.c"

int hackrf_is_streaming(hackrf_device* dev) {
    static int step;
    switch (++step) {
    case 1:
        feed(context, 0, 0, 0.43);
        return HACKRF_TRUE; // run the actual CLI input loop
    case 2:
        // Four outstanding full-size old transfers, then the new station.
        feed(context, 5, 0, 4 * 131072.0 / 2000000);
        feed(context, 1, 0, 0.51);
        return HACKRF_TRUE;
    default: return 0;
    }
}
#else
int hackrf_is_streaming(hackrf_device* dev) {
    // WFM tunes 250 kHz above the requested frequency. The origin carries
    // 440 Hz, the exploratory station 2600 Hz. Delay four USB completions.
    static uint8_t iq[65536];
    static double phase, time_s;
    const double tone = (center == 101350000 || center == 100750000 || remaining > 0) ? 2600 : 440;
    if (remaining > 0) remaining--;
    for (int n = 0; n < (int)sizeof(iq) / 2; ++n) {
        double t = time_s;
        time_s += 1.0 / 2000000;
        phase += 2 * M_PI * (-250000 + 55000 * sin(2 * M_PI * tone * t)) / 2000000;
        iq[2*n] = (uint8_t)(int8_t)round(85 * cos(phase));
        iq[2*n+1] = (uint8_t)(int8_t)round(85 * sin(phase));
    }
    phase = fmod(phase, 2 * M_PI);
    hackrf_transfer transfer = { .rx_ctx = context, .buffer = iq, .valid_length = sizeof(iq), .buffer_length = sizeof(iq) };
    return callback(&transfer) ? 0 : HACKRF_TRUE;
}
#endif
