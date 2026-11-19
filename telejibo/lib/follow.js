// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// "Look at me" during a call. Jibo's attention service aims every tracked face at the top of
// its tracking box, which lands on the hair (D38). So TeleJibo aims the head itself: ENGAGED
// stays underneath, OFF goes on top while a person is tracked, and the head is pointed at that
// person's tracked position, raised to about eye height, one look at a time (D38, D41). With nobody
// tracked for a few seconds the OFF push is released, so ENGAGED turns Jibo towards voices
// until someone is tracked again.
// Runs on the robot's Node 6: ES2015 only.

// A look is an eased motion of about a second; a new one starts only after it ends. A look also
// needs the person off by more than STILL on CONFIRM checks in a row, so tracking noise and
// positions read while the head settles after a look do not move it (D41).
var TICK = 250;           // ms between checks of where the person is
var CONFIRM = 2;          // checks in a row off target before a look
var LOST_AFTER = 3000;    // ms without a tracked person before ENGAGED takes over again
var LOOK_LIMIT = 5000;    // ms a single look may take before it is cancelled
var STILL = 0.035;        // rad (about 2 degrees): closer than this, the head stays put

function vector(value) {
    return value && isFinite(value.x) && isFinite(value.y) && isFinite(value.z) ? {x: +value.x, y: +value.y, z: +value.z} : null;
}
function minus(a, b) { return {x: a.x - b.x, y: a.y - b.y, z: a.z - b.z}; }
function length(v) { return Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z); }
function angle(a, b) {
    var la = length(a), lb = length(b);
    if (!la || !lb) return Math.PI;
    return Math.acos(Math.max(-1, Math.min(1, (a.x * b.x + a.y * b.y + a.z * b.z) / (la * lb))));
}
// The page's timers throw "Illegal invocation" when called as methods of another object.
var PAGE_TIMERS = {
    setInterval: function (fn, ms) { return setInterval(fn, ms); },
    clearInterval: function (id) { clearInterval(id); }
};
function settle(held) {
    return held ? held.then(function (handle) { return handle && handle.release(); }).catch(function () {}) : Promise.resolve();
}
function cancel(handle) {
    return Promise.resolve().then(function () { if (handle && typeof handle.cancel === 'function') return handle.cancel(); }).catch(function () {});
}

class Follow {
    // options: log, raise (metres above the tracked position), timers {setInterval, clearInterval}, now
    constructor(jibo, options) {
        options = options || {};
        this.jibo = jibo; this.log = options.log || {info: function () {}, warn: function () {}};
        this.raise = isFinite(options.raise) ? +options.raise : 0;
        this.timers = options.timers || PAGE_TIMERS;
        this.now = options.now || function () { return Date.now(); };
        this.generation = 0; this.started = null; this.engaged = null; this.off = null; this.timer = null;
        // lookPending: the acquireTarget request until its look ends; lookHandle: its handle, once known.
        this.lookPending = null; this.lookHandle = null; this.lookSince = 0; this.lastSeen = 0;
        this.looks = 0; this.offTarget = 0; this.lookFailed = false; this.offFailed = false; this.tickFailed = false;
    }
    static available(jibo) { var e = jibo && jibo.expression; return !!(e && typeof e.pushAttentionMode === 'function'); }
    // Without these only Jibo's own ENGAGED tracking is left (the simulator, older systems).
    static canAim(jibo) {
        var e = jibo && jibo.expression;
        return !!(e && typeof e.acquireTarget === 'function' && jibo.lps && 'motionData' in jibo.lps);
    }
    modes() { var m = this.jibo.expression.AttentionMode || {}; return {engaged: m.ENGAGED || 'ENGAGED', off: m.OFF || 'OFF'}; }
    push(mode) { var e = this.jibo.expression; return Promise.resolve().then(function () { return e.pushAttentionMode(mode); }); }

    // Resolves true once ENGAGED is pushed and the loop runs, false if stopped meanwhile;
    // rejects otherwise, with nothing left pushed.
    start() {
        if (this.started) return this.started;
        var self = this, generation = ++this.generation;
        this.engaged = this.push(this.modes().engaged);
        this.started = this.engaged.then(function () {
            if (generation !== self.generation) return false;
            if (!Follow.canAim(self.jibo)) { self.log.info('tracking: Jibo\'s own face tracking (no aiming here)'); return true; }
            self.lastSeen = self.now();
            self.timer = self.timers.setInterval(function () { self.tick(); }, TICK);
            self.tick();
            return true;
        }).catch(function (error) {
            if (generation === self.generation) self.stop();
            throw error;
        });
        return this.started;
    }
    stop() {
        this.generation++;
        if (this.timer) { this.timers.clearInterval(this.timer); this.timer = null; }
        var look = this.lookHandle, off = this.off, engaged = this.engaged;
        this.lookPending = null; this.lookHandle = null;
        this.off = null; this.engaged = null; this.started = null;
        if (this.looks) { this.log.info('tracking: ' + this.looks + ' looks this call'); this.looks = 0; }
        return Promise.all([cancel(look), settle(off), settle(engaged)]).then(function () {});
    }

    // Runs on a timer, so nothing may throw out of it (odd LPS data included).
    tick() {
        if (!this.timer) return;
        try { this.step(this.now()); } catch (error) {
            if (!this.tickFailed) { this.tickFailed = true; this.log.warn('tracking: skipped a look:', error && error.message || error); }
        }
    }
    step(now) {
        var person = this.nearest();
        if (this.lookPending && now - this.lookSince > LOOK_LIMIT) {
            var stuck = this.lookHandle;
            this.lookPending = null; this.lookHandle = null;
            cancel(stuck);
        }
        if (person) {
            this.lastSeen = now;
            if (!this.off) this.pushOff();
            this.aim(person);
        } else if (this.off && now - this.lastSeen >= LOST_AFTER) {
            var held = this.off, look = this.lookHandle;
            this.off = null; this.lookPending = null; this.lookHandle = null;
            cancel(look); settle(held);
            this.log.info('tracking: nobody in view; Jibo turns to voices again');
        }
    }
    // If Jibo refuses OFF, ENGAGED would pull against the looks: log once and try again next tick.
    pushOff() {
        var self = this, pushed = this.off = this.push(this.modes().off);
        pushed.then(function () {
            if (self.off === pushed) self.log.info('tracking: following the person in view');
        }, function (error) {
            if (self.off !== pushed) return;
            self.off = null;
            if (!self.offFailed) { self.offFailed = true; self.log.warn('tracking: attention OFF refused:', error && (error.code || error.message) || error); }
        });
    }
    head() {
        var features = this.jibo.expression.features, head = features && features.head;
        var position = head && vector(head.position), direction = head && vector(head.direction);
        return position && direction ? {position: position, direction: direction} : null;
    }
    // The tracked person nearest to where the head points now, so it stays with the same person.
    nearest() {
        var data = this.jibo.lps.motionData, entities = data && Array.isArray(data.entities) ? data.entities : [];
        var head = this.head(), best = null, bestScore = Infinity;
        entities.forEach(function (entity) {
            if (!entity || entity.description !== 'person' || !(entity.confidence >= 0)) return;
            var part = entity.parts && entity.parts[0], trackers = part && part.value && part.value.trackers;
            if (trackers && trackers[0] && trackers[0].inFOV === false) return;
            var position = vector(entity.position);
            if (!position) return;
            var score = head ? angle(head.direction, minus(position, head.position)) : length(position);
            if (score < bestScore) { best = position; bestScore = score; }
        });
        return best;
    }
    aim(position) {
        if (this.lookPending) { this.offTarget = 0; return; }
        var target = {x: position.x, y: position.y, z: position.z + this.raise}, head = this.head();
        if (head && angle(head.direction, minus(target, head.position)) < STILL) { this.offTarget = 0; return; }
        if (++this.offTarget < CONFIRM) return;
        this.offTarget = 0;
        var self = this, expression = this.jibo.expression;
        var pending = this.lookPending = Promise.resolve().then(function () { return expression.acquireTarget({position: target}); });
        this.lookSince = this.now(); this.looks++;
        pending.then(function (handle) {
            if (self.lookPending !== pending) { cancel(handle); return; }
            self.lookHandle = handle;
            return handle && handle.promise;
        }).catch(function (error) {
            if (self.lookPending === pending && !self.lookFailed) {
                self.lookFailed = true;
                self.log.warn('tracking: look failed:', error && (error.code || error.message) || error);
            }
        }).then(function () {
            if (self.lookPending === pending) { self.lookPending = null; self.lookHandle = null; }
        });
    }
}
Follow.TICK = TICK; Follow.CONFIRM = CONFIRM; Follow.LOST_AFTER = LOST_AFTER; Follow.LOOK_LIMIT = LOOK_LIMIT; Follow.STILL = STILL;
module.exports = Follow;
