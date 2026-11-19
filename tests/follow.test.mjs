import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require = createRequire(import.meta.url);
const Follow = require('../telejibo/lib/follow');

const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 6; i++) await tick(); };

// A fake Jibo: an attention stack, looks that finish when the test says so, LPS people and a head.
function robot({aim = true} = {}) {
    const stack = [], looks = [], log = [];
    let clock = 0, interval = null;
    const jibo = {
        expression: {
            AttentionMode: {ENGAGED: 'ENGAGED', OFF: 'OFF'},
            pushAttentionMode(mode) {
                const handle = {mode, released: 0, release() { this.released++; stack.splice(stack.indexOf(handle), 1); return Promise.resolve(); }};
                stack.push(handle); return Promise.resolve(handle);
            },
            features: {head: {position: {x: 0, y: 0, z: 0.3}, direction: {x: 1, y: 0, z: 0}}}
        },
        lps: {motionData: {entities: []}}
    };
    if (aim) jibo.expression.acquireTarget = (options) => {
        const look = {options, cancelled: 0}; let finish;
        look.promise = new Promise(resolve => { finish = resolve; });
        look.finish = () => finish(); look.cancel = () => { look.cancelled++; finish(); return Promise.resolve(); };
        looks.push(look); return Promise.resolve(look);
    };
    const person = (x, y, z, extra) => Object.assign({description: 'person', confidence: 1, position: {x, y, z}, parts: []}, extra);
    const timers = {setInterval(fn) { interval = fn; return 7; }, clearInterval(id) { assert.equal(id, 7); interval = null; }};
    const follow = new Follow(jibo, {raise: 0.04, timers, now: () => clock,
        log: {info: (...a) => log.push(a.join(' ')), warn: (...a) => log.push('WARN ' + a.join(' '))}});
    const advance = async (ms) => { clock += ms; if (interval) interval(); await settle(); };
    // Start, then the check that confirms the person is off target (Follow.CONFIRM in a row).
    const begin = async () => { await follow.start(); await settle(); await advance(Follow.TICK); };
    return {jibo, stack, looks, log, follow, person, advance, begin, modes: () => stack.map(h => h.mode), running: () => !!interval};
}

test('start pushes ENGAGED; a tracked person gets OFF on top and a look raised to eye height', async () => {
    const r = robot();
    r.jibo.lps.motionData.entities = [r.person(1, 0.2, 0.3)];
    assert.equal(await r.follow.start(), true);
    await settle();
    assert.deepEqual(r.modes(), ['ENGAGED', 'OFF']);
    assert.equal(r.looks.length, 0, 'one check off target is not enough');
    await r.advance(Follow.TICK);
    assert.equal(r.looks.length, 1);
    const p = r.looks[0].options.position;
    assert.deepEqual([p.x, p.y, +p.z.toFixed(3)], [1, 0.2, 0.34]);
});

test('one look at a time: none while one is still moving, none when already looking there', async () => {
    const r = robot();
    r.jibo.lps.motionData.entities = [r.person(1, 0.5, 0.3)];
    await r.begin();
    assert.equal(r.looks.length, 1);
    await r.advance(Follow.TICK); await r.advance(Follow.TICK);
    assert.equal(r.looks.length, 1, 'the first look is still moving');
    r.looks[0].finish(); await settle();
    await r.advance(Follow.TICK);
    assert.equal(r.looks.length, 1, 'the first check after a look only counts');
    await r.advance(Follow.TICK);
    assert.equal(r.looks.length, 2);
    r.looks[1].finish(); await settle();
    // The head points within Follow.STILL of the target: no new look; just outside it: a look,
    // but only when it stays outside for Follow.CONFIRM checks (one noisy check is ignored).
    const turn = (rad) => ({x: Math.cos(Math.atan2(0.5, 1) + rad), y: Math.sin(Math.atan2(0.5, 1) + rad), z: 0.04 / Math.hypot(1, 0.5)});
    const head = r.jibo.expression.features.head;
    head.direction = turn(Follow.STILL * 0.8);
    await r.advance(Follow.TICK); await r.advance(Follow.TICK);
    assert.equal(r.looks.length, 2);
    head.direction = turn(Follow.STILL * 1.5);
    await r.advance(Follow.TICK);
    head.direction = turn(Follow.STILL * 0.8);
    await r.advance(Follow.TICK);
    head.direction = turn(Follow.STILL * 1.5);
    await r.advance(Follow.TICK);
    assert.equal(r.looks.length, 2, 'off, on, off: never two in a row');
    await r.advance(Follow.TICK);
    assert.equal(r.looks.length, 3);
});

test('the person nearest to where the head points is followed; people out of view are skipped', async () => {
    const r = robot();
    const hidden = r.person(1, 0, 0.3, {parts: [{value: {trackers: [{inFOV: false}]}}]});
    r.jibo.lps.motionData.entities = [hidden, r.person(1, -1, 0.3), r.person(1, 0.2, 0.3), {description: 'motion', position: {x: 1, y: 0, z: 0.3}}];
    await r.begin();
    assert.equal(r.looks[0].options.position.y, 0.2);
});

test('nobody tracked for a while hands back to ENGAGED; a person coming back gets OFF again', async () => {
    const r = robot();
    r.jibo.lps.motionData.entities = [r.person(1, 0.2, 0.3)];
    await r.begin();
    r.looks[0].finish(); await settle();
    r.jibo.lps.motionData.entities = [];
    await r.advance(Follow.LOST_AFTER - 1);
    assert.deepEqual(r.modes(), ['ENGAGED', 'OFF'], 'a short gap keeps OFF');
    await r.advance(1);
    assert.deepEqual(r.modes(), ['ENGAGED']);
    r.jibo.lps.motionData.entities = [r.person(1, -0.3, 0.3)];
    await r.advance(Follow.TICK);
    assert.deepEqual(r.modes(), ['ENGAGED', 'OFF']);
    await r.advance(Follow.TICK);
    assert.equal(r.looks.length, 2);
});

test('stop clears the timer, cancels the moving look and releases OFF and ENGAGED', async () => {
    const r = robot();
    r.jibo.lps.motionData.entities = [r.person(1, 0.2, 0.3)];
    await r.begin();
    await r.follow.stop();
    assert.equal(r.running(), false);
    assert.deepEqual(r.modes(), []);
    assert.equal(r.looks[0].cancelled, 1);
    assert.ok(r.log.includes('tracking: 1 looks this call'));
});

test('stop before the pushes land still releases them, and no loop starts', async () => {
    const r = robot();
    const started = r.follow.start();
    const stopped = r.follow.stop();
    assert.equal(await started, false);
    await stopped; await settle();
    assert.deepEqual(r.modes(), []);
    assert.equal(r.running(), false);
});

test('a look that never finishes is cancelled after its time limit and the next one goes', async () => {
    const r = robot();
    r.jibo.lps.motionData.entities = [r.person(1, 0.2, 0.3)];
    await r.begin();
    for (let t = 0; t <= Follow.LOOK_LIMIT + Follow.CONFIRM * Follow.TICK; t += Follow.TICK) await r.advance(Follow.TICK);
    assert.equal(r.looks[0].cancelled, 1);
    assert.equal(r.looks.length, 2);
    await r.follow.stop();
});

test('a look that fails is logged once and tried again on the next tick', async () => {
    const r = robot();
    let tries = 0;
    r.jibo.expression.acquireTarget = () => { tries++; return Promise.reject(Object.assign(Error('no'), {code: 'busy'})); };
    r.jibo.lps.motionData.entities = [r.person(1, 0.2, 0.3)];
    await r.begin();
    for (let i = 0; i < 4; i++) await r.advance(Follow.TICK);
    assert.equal(tries, 3);
    assert.equal(r.log.filter(l => l.startsWith('WARN')).length, 1);
    await r.follow.stop();
    assert.deepEqual(r.modes(), []);
});

test('without acquireTarget only ENGAGED is pushed, and stop releases it', async () => {
    const r = robot({aim: false});
    assert.equal(Follow.canAim(r.jibo), false);
    assert.equal(await r.follow.start(), true);
    assert.deepEqual(r.modes(), ['ENGAGED']);
    assert.equal(r.running(), false);
    await r.follow.stop();
    assert.deepEqual(r.modes(), []);
});

test('a refused ENGAGED push rejects start and leaves nothing held', async () => {
    const r = robot();
    r.jibo.expression.pushAttentionMode = () => Promise.reject(Error('refused'));
    await assert.rejects(r.follow.start(), /refused/);
    assert.equal(r.running(), false);
    await r.follow.stop();
});

test('a refused OFF push is logged once and tried again on the next tick', async () => {
    const r = robot(), push = r.jibo.expression.pushAttentionMode;
    let refuse = 2;
    r.jibo.expression.pushAttentionMode = (mode) => mode === 'OFF' && refuse-- > 0 ? Promise.reject(Error('busy')) : push(mode);
    r.jibo.lps.motionData.entities = [r.person(1, 0.2, 0.3)];
    await r.follow.start(); await settle();
    assert.deepEqual(r.modes(), ['ENGAGED']);
    await r.advance(Follow.TICK);
    await r.advance(Follow.TICK);
    assert.deepEqual(r.modes(), ['ENGAGED', 'OFF']);
    assert.equal(r.log.filter(l => l.startsWith('WARN')).length, 1);
    assert.equal(r.log.filter(l => l === 'tracking: following the person in view').length, 1, 'only an accepted OFF is logged');
    await r.follow.stop();
    assert.deepEqual(r.modes(), []);
});

test('odd LPS data never throws out of the timer; it is logged once', async () => {
    const r = robot();
    r.jibo.lps.motionData.entities = [r.person(1, 0.2, 0.3, {parts: [{value: {trackers: [null]}}]})];
    await r.begin();
    assert.equal(r.looks.length, 1, 'an empty tracker entry is not a reason to skip the person');
    Object.defineProperty(r.jibo.lps, 'motionData', {get() { throw Error('lps gone'); }});
    await r.advance(Follow.TICK);
    await r.advance(Follow.TICK);
    assert.equal(r.log.filter(l => l.startsWith('WARN tracking: skipped')).length, 1);
    await r.follow.stop();
});

test('the default timers work with page timers that refuse a borrowed this, as on the robot', async () => {
    const real = {setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval};
    const started = [], cleared = [];
    // Like Chromium: calling the timer as a method of another object is an "Illegal invocation".
    globalThis.setInterval = function (fn, ms) {
        if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
        started.push(ms); return 99;
    };
    globalThis.clearInterval = function (id) {
        if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
        cleared.push(id);
    };
    try {
        const r = robot();
        const follow = new Follow(r.jibo, {raise: 0.04});
        assert.equal(await follow.start(), true);
        assert.deepEqual(started, [Follow.TICK]);
        await follow.stop();
        assert.deepEqual(cleared, [99]);
        assert.deepEqual(r.modes(), []);
    } finally {
        Object.assign(globalThis, real);
    }
});

test('a start that fails after ENGAGED is pushed releases it again', async () => {
    const r = robot();
    const follow = new Follow(r.jibo, {timers: {setInterval() { throw new TypeError('Illegal invocation'); }, clearInterval() {}}});
    await assert.rejects(follow.start(), /Illegal invocation/);
    await settle();
    assert.deepEqual(r.modes(), []);
    assert.equal(await follow.stop(), undefined);
});
