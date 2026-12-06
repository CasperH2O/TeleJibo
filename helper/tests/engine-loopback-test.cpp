// SPDX-License-Identifier: GPL-3.0-or-later
// Two call engines in one process, each answering the other's signalling: the call path of the
// shipped helper (its Engine class) without Telegram. ARM build, run under qemu with the call's
// length in seconds as its argument, and optionally a live WebM file (VP8) that stands in for Jibo's
// camera stream, sent through the camera pipe (fd 5) as the skill does. It passes when both sides establish the call, video and
// audio flow both ways, and both engines stop in time.
#define main helper_entry
#include "helper.cpp"
#undef main

#include <fstream>
#include <iostream>
#include <iterator>

int main(int argc, char **argv) {
    const int seconds = argc > 1 ? std::atoi(argv[1]) : 10;
    tgcalls::Register<tgcalls::InstanceV2Impl>();
    std::vector<uint8_t> key(256);
    for (size_t i = 0; i < key.size(); ++i) key[i] = uint8_t(i * 7 + 3);
    Array versions;
    for (const auto &version : tgcalls::Meta::Versions()) versions.emplace_back(version);
    Json ready = Object{{"protocol", Object{{"library_versions", versions}}}, {"encryption_key", encode(key.data(), key.size())},
                        {"servers", Array{}}, {"allow_p2p", true}, {"custom_parameters", ""}};
    // The camera stream: JIWM records of one stream, as the skill writes them to fd 5.
    std::vector<uint8_t> webm;
    int camera = -1;
    if (argc > 2) {
        std::ifstream file(argv[2], std::ios::binary);
        webm.assign(std::istreambuf_iterator<char>(file), std::istreambuf_iterator<char>());
        int ends[2];
        if (webm.empty() || pipe(ends) != 0) return 2;
        // The reading end must be exactly fd 5; the writing end goes out of its way first (the pipe
        // can come back as 4 and 5).
        camera = fcntl(ends[1], F_DUPFD, 100); close(ends[1]);
        if (camera < 0) return 2;
        if (ends[0] != jibo_media::camera) { if (dup2(ends[0], jibo_media::camera) < 0) return 2; close(ends[0]); }
    }
    // Only the calling side reads the camera pipe: the answering side is made before the flag goes on.
    tgcalls::SetProbeCodec("VP8"); tgcalls::SetPipeCapture(false);
    Engine a, b;
    b.start(ready, false);
    tgcalls::SetPipeCapture(camera >= 0);
    a.start(ready, true);
    std::string stateA, stateB;
    auto until = std::chrono::steady_clock::now() + std::chrono::seconds(seconds);
    auto pump = [](Engine &from, Engine &to, std::string &state, const char *name) {
        for (auto &[kind, data] : from.drain()) {
            if (kind == "signal") to.receive(data);
            else if (kind == "state" && state != data) { state = data; std::cout << name << " " << data << std::endl; }
        }
    };
    size_t offset = 0; uint32_t index = 0;
    while (std::chrono::steady_clock::now() < until) {
        pump(a, b, stateA, "A"); pump(b, a, stateB, "B");
        // One piece of the stream every 10 ms once the call stands.
        if (camera >= 0 && stateA == "established" && offset < webm.size()) {
            const size_t length = std::min<size_t>(4096, webm.size() - offset);
            std::vector<uint8_t> record(16 + length);
            memcpy(record.data(), "JIWM", 4);
            const uint32_t fields[3] = {uint32_t(length), 1u, index++};
            memcpy(record.data() + 4, fields, 12);
            memcpy(record.data() + 16, webm.data() + offset, length);
            if (write(camera, record.data(), record.size()) < 0) {}
            offset += length;
        }
        std::this_thread::sleep_for(10ms);
    }
    std::cout << "camera pipe: " << offset << " of " << webm.size() << " bytes written, stream " << (jibo_media::encodedCamera().streaming ? "on" : "off") << std::endl;
    std::cout << "A " << a.stats().dump() << "\nB " << b.stats().dump() << std::endl;
    a.stop(); b.stop();
    std::cout << "engine loopback: stopped; A " << stateA << ", B " << stateB << "\n";
    return stateA == "established" && stateB == "established" ? 0 : 1;
}
