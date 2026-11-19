// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// The live microphone for a call on the robot: `arecord` on ALSA `default` (BEam 3.1.9 gives
// skills the audio service's processed voice there) in a child process, mono S16LE 48 kHz in
// 10 ms periods, written to the helper as S16LE stereo 48 kHz (HELPER.md, fd 3). Steady
// small periods keep the helper's jitter buffer short; an ALSA failure ends only the child (D37).
// Nothing is recorded or stored, and no mixer or listening mode is touched.
// Runs on the robot's Node 6: ES2015 only.
var EventEmitter = require('events'), fs = require('fs');

var COMMAND = '/usr/bin/arecord', RATE = 48000;
var pipeQueue = require('./pipe-queue'), queued = pipeQueue.queued, QUEUE_LIMIT = pipeQueue.AUDIO_LIMIT;

// Mono S16LE to interleaved stereo S16LE. `state.odd` carries a byte split across chunks.
function stereo(chunk, state) {
    var bytes = state.odd ? Buffer.concat([state.odd, chunk]) : chunk;
    var whole = bytes.length - bytes.length % 2;
    state.odd = whole < bytes.length ? Buffer.from(bytes.slice(whole)) : null;
    var out = Buffer.alloc(whole * 2);
    for (var i = 0, at = 0; i < whole; i += 2, at += 4) {
        out[at] = out[at + 2] = bytes[i];
        out[at + 1] = out[at + 3] = bytes[i + 1];
    }
    return out;
}

// arecord exists only on the robot; the simulator uses the page microphone.
function available(exists) {
    exists = exists || fs.existsSync;
    try { return exists(COMMAND) && exists('/opt/jibo/Jibo/Skills'); } catch (_) { return false; }
}

class ProcessMicrophone extends EventEmitter {
    // options.active(): whether a call wants the audio now; outside a call it is discarded.
    constructor(jibo, options) {
        super(); this.jibo = jibo; this.options = options || {};
        this.closed = true; this.recorder = null; this.stopping = null; this.deadline = null; this.cancelStart = null;
        this.generation = 0; this.sent = 0; this.dropped = 0;
    }
    isPrivate() { return !!(this.jibo.privacyController && this.jibo.privacyController.enabled); }
    note(text) { if (this.options.log) this.options.log.info(text); }
    start(destination) {
        var self = this, options = this.options;
        if (!this.closed) return Promise.reject(Error('microphone_already_started'));
        // An arecord that has not closed yet still holds the device.
        if (this.recorder) return Promise.reject(Error('microphone_still_stopping'));
        if (this.isPrivate()) return Promise.reject(Error('microphone_privacy'));
        this.closed = false; this.sent = 0; this.dropped = 0;
        var generation = ++this.generation;
        return new Promise(function (resolve, reject) {
            var ready = false, failed = false, said = '', state = {};
            function current() { return !self.closed && generation === self.generation; }
            function fail(error) {
                if (!current() || failed) return;
                failed = true; self.cancelStart = null;
                // The stop stays in this.stopping, so the owner's stop() still waits for arecord.
                self.stop().catch(function () {});
                if (!ready) reject(error);
                self.emit('failure', error);
            }
            self.cancelStart = function () { if (!ready) reject(Error('microphone_closed')); };
            self.deadline = setTimeout(function () { fail(Error('microphone_no_frames')); }, options.timeoutMs || 5000);
            var args = ['-D', 'default', '-f', 'S16_LE', '-r', String(RATE), '-c', '1', '-t', 'raw', '-q',
                '--period-time=10000', '--buffer-time=100000', '-'];
            var child;
            try { child = (options.spawn || require('child_process').spawn)(options.command || COMMAND, args, {stdio: ['ignore', 'pipe', 'pipe']}); }
            catch (error) { return fail(error); }
            var recorder = self.recorder = {child: child, done: false};
            recorder.closed = new Promise(function (done) {
                function end() { recorder.done = true; done(); }
                child.once('close', end); child.once('error', end);
            });
            self.note('microphone: arecord default (pid ' + child.pid + '), mono ' + RATE + ' Hz in 10 ms periods; helper input: stereo S16LE ' + RATE + ' Hz');
            child.on('error', function (error) { fail(error); });
            // Kept for the failure line: the last 600 characters arecord wrote.
            child.stderr.on('data', function (bytes) { said = (said + String(bytes)).slice(-600); });
            // 'close' comes after stderr is read to the end, so the reason is in `said`.
            child.on('close', function (code, signal) {
                fail(Error('microphone_process_ended: ' + (said.trim().slice(-300) || 'code ' + code + (signal ? ', ' + signal : ''))));
            });
            child.stdout.on('data', function (chunk) {
                if (!current() || failed) return;
                if (self.isPrivate()) return fail(Error('microphone_privacy'));
                var bytes = stereo(chunk, state);
                try {
                    if (bytes.length && (!options.active || options.active())) {
                        if (queued(destination) + bytes.length <= QUEUE_LIMIT) { destination.write(bytes); self.sent++; }
                        else self.dropped++;
                    }
                } catch (error) { return fail(error); }
                if (!ready) {
                    ready = true; clearTimeout(self.deadline); self.cancelStart = null;
                    self.note('microphone: first audio (' + chunk.length + ' bytes)');
                    resolve();
                }
            });
        });
    }
    // Resolves once arecord has closed. A stop in progress is shared; one that timed out
    // leaves the recorder in place, so the next stop tries again.
    stop() {
        var wasOpen = !this.closed;
        this.closed = true;
        clearTimeout(this.deadline);
        var cancel = this.cancelStart; this.cancelStart = null;
        if (cancel) cancel();
        if (wasOpen && this.sent + this.dropped) this.note('microphone: stopped; ' + this.sent + ' chunks to the call, ' + this.dropped + ' dropped (helper pipe full)');
        if (this.stopping) return this.stopping;
        var self = this, recorder = this.recorder;
        if (!recorder || recorder.done) { this.recorder = null; return Promise.resolve(); }
        var child = recorder.child, deadline;
        // arecord stops on SIGTERM; a stuck one is killed so it never keeps the microphone.
        var kill = setTimeout(function () { try { child.kill('SIGKILL'); } catch (_) {} }, 1000);
        try { child.kill('SIGTERM'); } catch (_) {}
        var late = new Promise(function (resolve, reject) { deadline = setTimeout(function () { reject(Error('microphone_cleanup_timeout')); }, 2000); });
        this.stopping = Promise.race([recorder.closed, late]).then(function () {
            clearTimeout(kill); clearTimeout(deadline);
            self.stopping = null; if (self.recorder === recorder) self.recorder = null;
        }, function (error) { clearTimeout(kill); self.stopping = null; throw error; });
        return this.stopping;
    }
}
module.exports = ProcessMicrophone;
module.exports.stereo = stereo;
module.exports.available = available;
module.exports.QUEUE_LIMIT = QUEUE_LIMIT;
