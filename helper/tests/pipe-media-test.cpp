// SPDX-License-Identifier: GPL-3.0-or-later
#include "../media/pipe-media.h"
#include <csignal>
#include <cstdlib>
#include <iostream>

// Always evaluated: the checked expressions carry pipe/write side effects.
#define check(expression) do { if (!(expression)) { \
    std::cerr << "check failed: " #expression " at line " << __LINE__ << "\n"; std::exit(1); } } while (0)

int main() {
    std::signal(SIGPIPE, SIG_IGN);
    int input[2]; check(pipe(input) == 0);
    {
        jibo_media::Reader reader(input[0], 24);
        std::array<uint8_t, 24> bytes{}, expected{};
        for (int i = 0; i < 24; ++i) expected[i] = uint8_t(i);
        check(write(input[1], expected.data(), 9) == 9);
        check(!reader.frame(bytes.data()));
        check(write(input[1], expected.data() + 9, 15) == 15);
        check(reader.frame(bytes.data())); check(bytes == expected);
        close(input[1]); check(!reader.frame(bytes.data())); check(reader.failed);
    }
    close(input[0]);
    int stale[2]; check(pipe(stale) == 0);
    {
        std::array<uint8_t, 8> bytes{};
        check(write(stale[1], "previous", 8) == 8);
        jibo_media::Reader reader(stale[0], 8);
        check(!reader.frame(bytes.data()) && !reader.failed);
        bytes.fill(4); check(write(stale[1], bytes.data(), 8) == 8);
        check(reader.frame(bytes.data()) && bytes[0] == 4);
        check(!reader.frame(bytes.data()) && !reader.failed);
    }
    close(stale[0]); close(stale[1]);
    int output[2]; check(pipe(output) == 0);
    {
        jibo_media::Writer writer(output[1], 1920);
        check(!writer.push(std::vector<uint8_t>(1921)));
        check(writer.push(std::vector<uint8_t>(1920, 42)));
        pollfd wait{output[0], POLLIN, 0}; check(poll(&wait, 1, 1000) == 1);
        std::array<uint8_t, 1920> bytes{}; check(read(output[0], bytes.data(), bytes.size()) == 1920);
        for (auto value : bytes) check(value == 42);
    }
    close(output[0]); close(output[1]);
    auto receive = [](int fd, size_t size) {
        std::vector<uint8_t> bytes(size); size_t filled = 0;
        while (filled < size) {
            pollfd wait{fd, POLLIN, 0}; check(poll(&wait, 1, 1000) == 1);
            auto n = read(fd, bytes.data() + filled, size - filled); check(n > 0); filled += size_t(n);
        }
        return bytes;
    };
    int stalled[2]; check(pipe(stalled) == 0);
    {
        // A reader that pauses mid-frame still gets the whole frame, then the next one.
        jibo_media::Writer writer(stalled[1], 1 << 20);
        std::vector<uint8_t> frame(200000);
        for (size_t i = 0; i < frame.size(); ++i) frame[i] = uint8_t(i % 251);
        check(writer.push(frame));
        std::this_thread::sleep_for(std::chrono::milliseconds(400));
        check(receive(stalled[0], frame.size()) == frame);
        check(writer.push(std::vector<uint8_t>(64, 7)));
        check(receive(stalled[0], 64) == std::vector<uint8_t>(64, 7));
        check(!writer.failed && writer.dropped == 0);
    }
    close(stalled[0]); close(stalled[1]);
    int full[2]; check(pipe(full) == 0);
    {
        // A frame that cannot start within 250 ms is dropped whole; the writer carries on.
        jibo_media::Writer writer(full[1], 4096);
        std::array<uint8_t, 4096> filler{}; size_t buffered = 0;
        for (ssize_t n; (n = write(full[1], filler.data(), filler.size())) > 0;) buffered += size_t(n);
        check(writer.push(std::vector<uint8_t>(64, 1)));
        std::this_thread::sleep_for(std::chrono::milliseconds(400));
        check(writer.dropped == 1);
        receive(full[0], buffered);
        check(writer.push(std::vector<uint8_t>(64, 2)));
        check(receive(full[0], 64) == std::vector<uint8_t>(64, 2));
        check(!writer.failed);
    }
    close(full[0]); close(full[1]);
    int camera[2]; check(pipe(camera) == 0);
    {
        // Framed camera input: a frame cut short before (or while) a reader exists never
        // shifts later frames, and only the newest complete frame is delivered.
        auto framed = [](uint8_t value, size_t size) {
            auto header = jibo_media::cameraHeader(4, 2);
            std::vector<uint8_t> bytes(header.begin(), header.end());
            bytes.insert(bytes.end(), size, value); return bytes;
        };
        auto send = [&](const std::vector<uint8_t> &bytes) {
            check(write(camera[1], bytes.data(), bytes.size()) == ssize_t(bytes.size()));
        };
        std::array<uint8_t, 12> bytes{};
        auto stale = framed(1, 12); stale.resize(17); send(stale);
        jibo_media::FrameReader reader(camera[0], 4, 2);
        check(!reader.frame(bytes.data()) && !reader.failed);
        auto cut = framed(2, 12); cut.resize(9); send(cut);
        send(framed(3, 12));
        check(reader.frame(bytes.data()) && bytes[0] == 3 && bytes[11] == 3);
        send(framed(4, 12)); send(framed(5, 12));
        auto split = framed(6, 12); send(std::vector<uint8_t>(split.begin(), split.begin() + 5));
        check(reader.frame(bytes.data()) && bytes[0] == 5);
        check(!reader.frame(bytes.data()));
        send(std::vector<uint8_t>(split.begin() + 5, split.end()));
        check(reader.frame(bytes.data()) && bytes[0] == 6);
        // Cut after a whole header: the next frame's header inside the payload wins.
        auto headerOnly = framed(7, 12); headerOnly.resize(15); send(headerOnly); send(framed(8, 12));
        check(reader.frame(bytes.data()) && bytes[0] == 8 && bytes[11] == 8);
        close(camera[1]); check(!reader.frame(bytes.data()) && reader.failed);
    }
    close(camera[0]);
    int audio[2]; check(pipe(audio) == 0);
    {
        // Microphone jitter buffer: waits for 3 frames, then plays; running dry means a new
        // wait, counted as an underrun once audio comes back; more than 6 waiting is
        // trimmed back to 3, oldest first.
        std::array<uint8_t, 4> bytes{};
        check(write(audio[1], "old!", 4) == 4);
        jibo_media::AudioReader reader(audio[0], 4, 3, 6);
        auto send = [&](uint8_t value, int count) {
            for (int i = 0; i < count; ++i) { bytes.fill(value); check(write(audio[1], bytes.data(), 4) == 4); }
        };
        check(!reader.frame(bytes.data()) && !reader.failed());
        send(1, 2); check(write(audio[1], "ab", 2) == 2);
        check(!reader.frame(bytes.data()));
        check(write(audio[1], "cd", 2) == 2);
        check(reader.frame(bytes.data()) && bytes[0] == 1);
        check(reader.frame(bytes.data()) && bytes[0] == 1);
        check(reader.frame(bytes.data()) && bytes[0] == 'a' && bytes[3] == 'd');
        check(!reader.frame(bytes.data()) && reader.underruns == 0);
        send(2, 2); check(!reader.frame(bytes.data()) && reader.underruns == 0);
        send(3, 1); check(reader.frame(bytes.data()) && bytes[0] == 2 && reader.underruns == 1);
        send(4, 7);   // 2 + 7 = 9 waiting: trimmed to 3, keeping the newest
        check(reader.frame(bytes.data()) && bytes[0] == 4 && reader.dropped == 6);
        check(reader.frame(bytes.data()) && reader.frame(bytes.data()) && bytes[0] == 4);
        check(!reader.frame(bytes.data()) && reader.underruns == 1 && reader.dropped == 6);
        // A partly read frame counts as the first one trimmed; the rest stay aligned.
        send(5, 2); check(write(audio[1], "xy", 2) == 2);
        check(!reader.frame(bytes.data()));
        check(write(audio[1], "zw", 2) == 2); send(6, 6);
        check(reader.frame(bytes.data()) && bytes[0] == 6 && reader.dropped == 12 && reader.underruns == 2);
        close(audio[1]);
        check(reader.frame(bytes.data()) && reader.frame(bytes.data()));
        check(!reader.frame(bytes.data()) && !reader.frame(bytes.data()) && reader.failed());
    }
    close(audio[0]);
    int slow[2]; check(pipe(slow) == 0);
    {
        // Delay left by a stall drains slowly: more than start + slack (2 + 2) waiting for
        // 5 frames in a row loses one frame; at 4 or fewer nothing is lost.
        jibo_media::AudioReader reader(slow[0], 4, 2, 50, 2, 5);
        std::array<uint8_t, 4> bytes{}; bytes.fill(9);
        auto send = [&](int count) { for (int i = 0; i < count; ++i) check(write(slow[1], bytes.data(), 4) == 4); };
        send(6);
        for (int i = 0; i < 4; ++i) { check(reader.frame(bytes.data())); send(1); }
        check(reader.dropped == 0);
        check(reader.frame(bytes.data()) && reader.dropped == 1);
        for (int i = 0; i < 20; ++i) { check(reader.frame(bytes.data())); send(1); }
        check(reader.dropped == 1 && reader.underruns == 0);
    }
    close(slow[0]); close(slow[1]);
    {
        // The frame clock keeps a 10 ms grid whatever each frame took, and starts a new
        // grid after a stall instead of rushing.
        using namespace std::chrono;
        jibo_media::FrameClock clock; auto t = steady_clock::time_point(seconds(100));
        check(clock.wait(t) == 10000);
        check(clock.wait(t + microseconds(12000)) == 8000);
        check(clock.wait(t + microseconds(31000)) == 0);
        check(clock.wait(t + microseconds(31500)) == 8500);
        check(clock.wait(t + milliseconds(500)) == 10000);
        check(clock.wait(t + milliseconds(510)) == 10000);
    }
    std::cout << "Private media pipes: fragmentation, EOF, stale drain, output, stalls, camera resync, microphone jitter buffer, frame clock and shutdown passed\n";
}
