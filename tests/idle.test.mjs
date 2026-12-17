import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require = createRequire(import.meta.url);
const createIdle = require('../telejibo/lib/idle');

function clocked(run) {
    return t => { t.mock.timers.enable({apis: ['setTimeout']}); return run(t); };
}

test('idle: fires once after the quiet time while watched, and not before', clocked(t => {
    let fired = 0;
    const idle = createIdle({ms: 1000, onIdle: () => ++fired});
    idle.watch(true);
    t.mock.timers.tick(999); assert.equal(fired, 0);
    t.mock.timers.tick(1); assert.equal(fired, 1);
    t.mock.timers.tick(5000); assert.equal(fired, 1, 'once');
}));

test('idle: a touch starts the time again; watching again while running keeps the clock', clocked(t => {
    let fired = 0;
    const idle = createIdle({ms: 1000, onIdle: () => ++fired});
    idle.watch(true);
    t.mock.timers.tick(800); idle.poke();
    t.mock.timers.tick(800); assert.equal(fired, 0, 'the touch moved the end');
    idle.watch(true);
    t.mock.timers.tick(199); assert.equal(fired, 0, 'a repeated watch does not restart it');
    t.mock.timers.tick(1); assert.equal(fired, 1);
}));

test('idle: leaving the watched screen or stopping cancels it, and a touch while not watched starts nothing', clocked(t => {
    let fired = 0;
    const idle = createIdle({ms: 1000, onIdle: () => ++fired});
    idle.poke(); t.mock.timers.tick(5000); assert.equal(fired, 0);
    idle.watch(true); t.mock.timers.tick(900); idle.watch(false); t.mock.timers.tick(5000); assert.equal(fired, 0);
    idle.poke(); t.mock.timers.tick(5000); assert.equal(fired, 0);
    idle.watch(true); idle.stop(); t.mock.timers.tick(5000); assert.equal(fired, 0);
    idle.watch(true); t.mock.timers.tick(1000); assert.equal(fired, 1, 'watching again after it fired starts a new time');
}));
