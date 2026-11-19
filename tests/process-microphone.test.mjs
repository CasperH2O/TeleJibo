import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createRequire} from 'node:module';
const require = createRequire(import.meta.url);
const Microphone = require('../telejibo/lib/process-microphone');

// A fake arecord: the test feeds its stdout and decides how it answers signals.
function devices({stubborn = false} = {}) {
    const spawned = [];
    const spawn = (command, args, options) => {
        const child = Object.assign(new EventEmitter(), {pid: 42, exitCode: null, signals: [], command, args, options,
            stdout: new EventEmitter(), stderr: new EventEmitter()});
        child.kill = (signal) => { child.signals.push(signal); if (!stubborn || signal === 'SIGKILL') child.end(null, signal); };
        child.end = (code, signal) => { child.exitCode = code === null ? null : code; child.signalCode = signal; child.emit('exit', code, signal); child.emit('close', code, signal); };
        spawned.push(child); return child;
    };
    const pipe = Object.assign(new EventEmitter(), {writableLength: 0, writes: [], write(bytes) { this.writes.push(bytes); return true; }});
    const mono = (...words) => { const b = Buffer.alloc(words.length * 2); words.forEach((w, i) => b.writeInt16LE(w, i * 2)); return b; };
    return {spawned, spawn, pipe, mono};
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('stereo: each mono sample goes to both channels, and a byte split across chunks is kept', () => {
    const state = {}, d = devices();
    const out = Microphone.stereo(d.mono(1, -2, 300), state);
    assert.deepEqual([0, 1, 2, 3, 4, 5].map(i => out.readInt16LE(i * 2)), [1, 1, -2, -2, 300, 300]);
    const word = d.mono(-1234);
    assert.equal(Microphone.stereo(word.slice(0, 1), state).length, 0);
    const joined = Microphone.stereo(Buffer.concat([word.slice(1), d.mono(7)]), state);
    assert.deepEqual([0, 1, 2, 3].map(i => joined.readInt16LE(i * 2)), [-1234, -1234, 7, 7]);
    assert.equal(state.odd, null);
});

test('it is chosen only where arecord and the robot\'s skills folder exist', () => {
    assert.equal(Microphone.available(() => true), true);
    assert.equal(Microphone.available(path => path !== '/usr/bin/arecord'), false);
    assert.equal(Microphone.available(path => path === '/usr/bin/arecord'), false);
    assert.equal(Microphone.available(() => { throw Error('no fs'); }), false);
});

test('arecord records mono 48 kHz in 10 ms periods; ready on first audio; sends only during a call', async () => {
    const d = devices(); let active = false;
    const microphone = new Microphone({}, {spawn: d.spawn, active: () => active});
    let ready = false; const started = microphone.start(d.pipe).then(() => { ready = true; });
    const child = d.spawned[0];
    assert.equal(child.command, '/usr/bin/arecord');
    assert.deepEqual(child.args, ['-D', 'default', '-f', 'S16_LE', '-r', '48000', '-c', '1', '-t', 'raw', '-q',
        '--period-time=10000', '--buffer-time=100000', '-']);
    assert.deepEqual(child.options.stdio, ['ignore', 'pipe', 'pipe']);
    await tick(); assert.equal(ready, false);
    child.stdout.emit('data', d.mono(5, 6)); await started;
    assert.equal(d.pipe.writes.length, 0, 'nothing leaves Jibo outside a call');
    active = true; child.stdout.emit('data', d.mono(5, 6));
    assert.equal(d.pipe.writes.length, 1); assert.equal(d.pipe.writes[0].length, 8);
    await microphone.stop();
    assert.deepEqual(child.signals, ['SIGTERM']);
    child.stdout.emit('data', d.mono(1)); assert.equal(d.pipe.writes.length, 1, 'nothing after stop');
});

test('a full helper pipe drops whole chunks instead of delaying the call', async () => {
    const d = devices(), microphone = new Microphone({}, {spawn: d.spawn});
    const started = microphone.start(d.pipe), child = d.spawned[0];
    d.pipe.writableLength = Microphone.QUEUE_LIMIT; child.stdout.emit('data', d.mono(1)); await started;
    assert.equal(d.pipe.writes.length, 0); assert.equal(microphone.dropped, 1);
    d.pipe.writableLength = 0; child.stdout.emit('data', d.mono(1));
    assert.equal(d.pipe.writes.length, 1);
    await microphone.stop();
});

test('privacy mode refuses the microphone and ends a running one', async () => {
    const d = devices(), jibo = {privacyController: {enabled: true}};
    const microphone = new Microphone(jibo, {spawn: d.spawn});
    await assert.rejects(microphone.start(d.pipe), /microphone_privacy/);
    assert.equal(d.spawned.length, 0);
    jibo.privacyController.enabled = false;
    const failures = []; microphone.on('failure', e => failures.push(e.message));
    const started = microphone.start(d.pipe), child = d.spawned[0];
    child.stdout.emit('data', d.mono(1)); await started;
    jibo.privacyController.enabled = true; child.stdout.emit('data', d.mono(2));
    assert.deepEqual(failures, ['microphone_privacy']);
    assert.equal(d.pipe.writes.length, 1);
    assert.deepEqual(child.signals, ['SIGTERM']);
});

test('arecord that fails, stays silent or ends fails the microphone and is never left running', async () => {
    const a = devices(), failing = new Microphone({}, {spawn: a.spawn});
    const first = failing.start(a.pipe);
    a.spawned[0].stderr.emit('data', Buffer.from('arecord: main:828: audio open error: Device or resource busy\n'));
    a.spawned[0].end(1, null);
    await assert.rejects(first, /microphone_process_ended: arecord: main:828: audio open error/);
    const b = devices(), silent = new Microphone({}, {spawn: b.spawn, timeoutMs: 20});
    await assert.rejects(silent.start(b.pipe), /microphone_no_frames/);
    assert.deepEqual(b.spawned[0].signals, ['SIGTERM']);
    const c = devices(), ended = new Microphone({}, {spawn: c.spawn});
    const failures = []; ended.on('failure', error => failures.push(error.message));
    const started = ended.start(c.pipe); c.spawned[0].stdout.emit('data', c.mono(0)); await started;
    c.spawned[0].end(null, 'SIGSEGV');
    assert.deepEqual(failures, ['microphone_process_ended: code null, SIGSEGV']);
    const missing = new Microphone({}, {spawn: () => { throw Object.assign(Error('spawn ENOENT'), {code: 'ENOENT'}); }});
    await assert.rejects(missing.start(c.pipe), /ENOENT/);
});

test('arecord\'s last words are kept even when they arrive after its exit', async () => {
    const d = devices(), microphone = new Microphone({}, {spawn: d.spawn});
    const started = microphone.start(d.pipe), child = d.spawned[0];
    child.exitCode = 1; child.emit('exit', 1, null);
    child.stderr.emit('data', Buffer.from('x'.repeat(700) + '\narecord: main:828: audio open error: Device or resource busy\n'));
    child.emit('close', 1, null);
    await assert.rejects(started, /^Error: microphone_process_ended: .*audio open error: Device or resource busy$/s);
});

test('after the microphone fails on its own, stop() still waits for arecord to close', async () => {
    const d = devices({stubborn: true}), microphone = new Microphone({}, {spawn: d.spawn, timeoutMs: 20});
    await assert.rejects(microphone.start(d.pipe), /microphone_no_frames/);
    const child = d.spawned[0];
    assert.deepEqual(child.signals, ['SIGTERM']);
    await assert.rejects(microphone.start(d.pipe), /microphone_still_stopping/);
    let done = false; const stopped = microphone.stop().then(() => { done = true; });
    await tick(); assert.equal(done, false, 'arecord has not closed yet');
    child.end(null, 'SIGTERM'); await stopped;
    assert.equal(done, true); assert.equal(microphone.recorder, null);
    assert.equal(d.spawned.length, 1);
});

test('stop during start rejects at once; a second start needs a stop first', async () => {
    const d = devices(), microphone = new Microphone({}, {spawn: d.spawn});
    const started = microphone.start(d.pipe);
    await assert.rejects(microphone.start(d.pipe), /microphone_already_started/);
    await microphone.stop();
    await assert.rejects(started, /microphone_closed/);
    assert.deepEqual(d.spawned[0].signals, ['SIGTERM']);
});

test('an arecord that ignores SIGTERM is killed after 1 s; one that never closes fails cleanup after 2 s', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const d = devices({stubborn: true}), microphone = new Microphone({}, {spawn: d.spawn});
    const started = microphone.start(d.pipe), child = d.spawned[0];
    child.stdout.emit('data', d.mono(1)); await started;
    let done = false; const stopped = microphone.stop().then(() => { done = true; });
    assert.deepEqual(child.signals, ['SIGTERM']);
    t.mock.timers.tick(1000); await stopped;
    assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']); assert.equal(done, true);
    const e = devices(), hung = new Microphone({}, {spawn: e.spawn});
    const again = hung.start(e.pipe), stuck = e.spawned[0];
    stuck.kill = (signal) => { stuck.signals.push(signal); };
    stuck.stdout.emit('data', e.mono(1)); await again;
    const cleanup = hung.stop();
    t.mock.timers.tick(2000);
    await assert.rejects(cleanup, /microphone_cleanup_timeout/);
    assert.deepEqual(stuck.signals, ['SIGTERM', 'SIGKILL']);
    // The recorder is kept, so the next stop tries again and succeeds once it closes.
    const retry = hung.stop(); assert.deepEqual(stuck.signals, ['SIGTERM', 'SIGKILL', 'SIGTERM']);
    stuck.end(null, 'SIGKILL'); await retry;
    assert.equal(hung.recorder, null);
});
