// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// Owner of the Telegram helper (bin/telegram-helper, an ARMv7 TDLib/tgcalls program; see
// docs/HELPER.md). Private stdin/stdout JSON-line pipes, a heartbeat lease and bounded
// output. No listener, raw-update logging or recordings.
var childProcess = require('child_process'), events = require('events'), fs = require('fs'), path = require('path');
var StringDecoder = require('string_decoder').StringDecoder;
var createLog = require('./log');
var VERSION = require('../package.json').version;

var EVENTS = ['helper', 'authorization', 'contacts', 'avatar', 'call', 'media', 'media_stats', 'camera', 'status', 'error', 'signed_out'];
var LOADER = '/lib/ld-linux-armhf.so.3';
// Exists only on a robot (the simulator never creates it).
var ROBOT_MARK = '/opt/jibo/Jibo/Skills';

// BEacon writes package files without execute permission. On a robot BEam 3.2.0 does not let a
// skill change that, so the helper starts through the dynamic loader, which only needs to read
// it (D45). The simulator cannot run the loader and keeps modes, so there the file gets its bit.
function launch(appRoot, options) {
    options = options || {};
    var file = options.fs || fs, bin = path.join(appRoot, 'bin'), executable = path.join(bin, 'telegram-helper');
    var mode = file.statSync(executable).mode;
    if (!(mode & 64) && !file.existsSync(ROBOT_MARK)) {
        try { file.chmodSync(executable, 488); mode = file.statSync(executable).mode; } catch (_) { /* refused */ }
    }
    if (mode & 64) return {command: executable, prefix: []};
    if (file.existsSync(options.loader || LOADER)) return {command: options.loader || LOADER, prefix: ['--library-path', bin, executable]};
    throw Error('helper_not_executable');
}

class Supervisor extends events.EventEmitter {
    constructor(options) {
        super();
        this.options = options;
        this.log = createLog(options.log, 'helper');
        this.child = null; this.buffer = ''; this.stopping = null; this.beat = null;
        this.failing = false; this.errorTail = '';
        this.decoder = new StringDecoder('utf8');
        this.timers = options.timers || require('timers');
    }
    start() {
        if (this.child) return true;
        var options = this.options, self = this, spec;
        try { spec = (options.launch || launch)(options.appRoot); }
        catch (_) { this.log.error('helper_not_executable'); this.emit('failure', 'helper_not_executable'); return false; }
        // The version is what Telegram's Devices list shows for this robot.
        var args = spec.prefix.concat(['--api-file', options.apiFile, '--state-dir', options.stateDir, '--app-version', VERSION, '--require-heartbeat']);
        if (options.media) args.push('--pipe-media');
        var spawn = options.spawn || childProcess.spawn;
        // BEam refuses a program the skill has no run-programs permission for by throwing here.
        try {
            this.child = spawn(spec.command, args, {cwd: options.dataRoot,
                env: {HOME: options.dataRoot, PATH: '/usr/bin:/bin', LANG: 'C', LD_LIBRARY_PATH: path.join(options.appRoot, 'bin')},
                stdio: options.media ? ['pipe', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe']});
        } catch (error) { this.child = null; this.log.error('helper_start_failed: ' + (error && error.message || error)); this.emit('failure', 'helper_start_failed'); return false; }
        var child = this.child;
        this.log.info('started via ' + (spec.prefix.length ? 'the dynamic loader' : 'the file itself') + '; media pipes', child.stdio ? child.stdio.length : 'unavailable');
        child.stdin.on('error', function () { self.fail('helper_input_failed'); });
        // Media pipes outlive each call's RobotMedia: writes still queued when the helper
        // exits fail with EPIPE, which must not become an uncaught error.
        if (options.media) for (var fd = 3; fd <= 6; ++fd) if (child.stdio && child.stdio[fd]) child.stdio[fd].on('error', function () {});
        child.stdout.on('data', function (data) {
            if (self.failing) return;
            self.buffer += self.decoder.write(data);
            var end;
            while ((end = self.buffer.indexOf('\n')) >= 0) {
                var line = self.buffer.slice(0, end); self.buffer = self.buffer.slice(end + 1);
                if (Buffer.byteLength(line) > 131072) { self.fail('helper_output_limit'); return; }
                try {
                    var value = JSON.parse(line);
                    if (!value || EVENTS.indexOf(value.event) < 0) throw Error('helper_event');
                    self.emit('status', value);
                } catch (_) { self.fail('helper_protocol'); return; }
            }
            if (Buffer.byteLength(self.buffer) > 131072) self.fail('helper_output_limit');
        });
        // Diagnostics are drained. Only the last 600 characters are kept, and logged when the helper
        // exits with an error code or a signal (a failed library check names its file and line there).
        child.stderr.on('data', function (data) { self.errorTail = (self.errorTail + data.toString('latin1')).slice(-600); });
        child.on('error', function () { self.fail('helper_start_failed'); });
        child.on('exit', function (code, signal) {
            self.log.info('exited; code', code, 'signal', signal || 'none');
            if ((code || signal) && self.errorTail) self.log.error('helper stderr: ' + self.errorTail.replace(/[^\x20-\x7e]+/g, ' ').trim());
            self.errorTail = '';
            if (self.beat !== null) self.timers.clearInterval(self.beat);
            self.beat = null;
            if (self.child === child) self.child = null;
            self.buffer = '';
            self.decoder = new StringDecoder('utf8');
            self.emit('gone');
        });
        this.beat = this.timers.setInterval(function () { self.send({method: 'ping'}); }, 1000);
        return true;
    }
    send(value) {
        if (!this.child || this.stopping || this.failing) return false;
        var line = JSON.stringify(value) + '\n';
        if (Buffer.byteLength(line) > 16384) throw Error('helper_input_limit');
        var stream = this.child.stdin;
        if (stream.destroyed || stream.writable === false || stream._writableState && stream._writableState.length > 65536) {
            this.fail('helper_input_blocked'); return false;
        }
        try { stream.write(line); return true; }
        catch (_) { this.fail('helper_input_failed'); return false; }
    }
    // A failure is reported once. A listener that answers it by sending to the helper (releasing
    // the media does) must not start another failure: that would recurse until the stack overflows
    // and the screen never leaves (D47).
    fail(reason) {
        if (this.failing) return;
        this.failing = true;
        this.log.error(reason);
        try { this.emit('failure', reason); } finally { this.stop(); }
    }
    stop() {
        if (this.stopping) return this.stopping;
        var self = this, child = this.child;
        if (this.beat !== null) this.timers.clearInterval(this.beat);
        this.beat = null;
        if (!child) { this.failing = false; return Promise.resolve(); }
        this.stopping = new Promise(function (resolve) {
            var term = null, kill = null, last = null, finished = false;
            function done() {
                if (finished) return;
                finished = true;
                if (term !== null) self.timers.clearTimeout(term);
                if (kill !== null) self.timers.clearTimeout(kill);
                if (last !== null) self.timers.clearTimeout(last);
                self.child = null; self.buffer = ''; self.stopping = null; self.failing = false;
                resolve();
            }
            child.once('exit', done);
            term = self.timers.setTimeout(function () { child.kill('SIGTERM'); }, 2000);
            kill = self.timers.setTimeout(function () { child.kill('SIGKILL'); }, 3500);
            // BEam force-closes a skill after 5 s: stop for good before that, exit event or not.
            last = self.timers.setTimeout(done, 4500);
            try { child.stdin.end('{"method":"close"}\n'); } catch (_) { child.kill('SIGTERM'); }
            if (child.exitCode !== null && child.exitCode !== undefined) done();
        });
        return this.stopping;
    }
}
module.exports = Supervisor;
module.exports.launch = launch;
