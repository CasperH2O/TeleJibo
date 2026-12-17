import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require = createRequire(import.meta.url);
const createScreen = require('../telejibo/lib/screen');
const CallTone = require('../telejibo/lib/call-tone');

function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return {promise, resolve, reject};
}
function fixture() {
    const ready = deferred(), sent = [], logs = [], tones = [];
    const log = {info() {}, debug() {}, warn(v) { logs.push(v); }, error(v) { logs.push(v); }};
    const jibo = {face: {views: {ActionData: {CALLBACK: 'callback'}, borderVisible: true}}, sound: {
        add(alias, options) {
            const tone = {alias, options, stopped: 0, removed: 0,
                play(o) { this.loaded = o.loaded; }, stop() { ++this.stopped; }};
            tones.push(tone); return tone;
        },
        remove(alias) { ++tones.find(t => t.alias === alias).removed; }
    }};
    const saved = [];
    const controller = {microphoneEnabled: false, releases: 0, settings: {background: false, orientation: 'auto', diagnostics: false, lookRaise: 4},
        setSetting(name, value) { saved.push([name, value]); this.settings = {...this.settings, [name]: value}; },
        setSelfView(on) { saved.push(['selfView', on]); },
        prepareMedia: () => ready.promise,
        releaseMedia() { ++this.releases; return Promise.resolve(); },
        send(v) { sent.push(v); return true; },
        hangup(id) { sent.push({method: 'call.hangup', call_id: id}); },
        setCamera() {}, setTracking: () => Promise.resolve(true)
    };
    const Screen = createScreen(jibo, class {constructor() { this.log = log; }}, controller);
    const screen = new Screen(), components = new Map();
    const config = screen.config(jibo.face.views);
    for (const item of config.componentConfigs) components.set(item.id, {...item, display: {visible: true}});
    screen.view = {getComponentById: id => components.get(id)};
    screen.ensureDecor = () => false; screen.panning = () => {}; screen.ticking = () => {}; screen.active = () => true;
    screen.state = 'ready'; screen.page = {users: [{id: 1, name: 'Alex', available: true}], offset: 0, total: 12};
    return {screen, controller, ready, sent, tones, logs, components, jibo, saved};
}
const contact = {id: 1, name: 'Alex', available: true};

test('dialing shows the call screen immediately but waits for decoded-frame readiness before requesting a call', async () => {
    const f = fixture(), dialing = f.screen.dial(contact);
    assert.equal(f.screen.screen, 'incoming');
    assert.equal(f.screen.isInterruptible, false);
    assert.equal(f.components.get('callerName').text, 'Alex');
    assert.equal(f.components.get('callerSub').text, 'Calling…');
    assert.equal(f.components.get('cancel').display.visible, true);
    assert.equal(f.tones.length, 1);
    assert.deepEqual(f.sent, []);
    f.ready.resolve(); await dialing;
    assert.deepEqual(f.sent, [{method: 'call.start', user_id: 1}]);
    f.screen.event({event: 'call', call_id: 7, outgoing: true, name: 'Alex', state: 'callStatePending'});
    f.screen.event({event: 'call', call_id: 7, outgoing: true, name: 'Alex', state: 'callStateReady'});
    assert.equal(f.screen.callTone.current, null);
    assert.equal(f.screen.muted, true);
    f.screen.halt();
});

test('cancel during media preparation prevents a late call request and allows another attempt', async () => {
    const f = fixture(), dialing = f.screen.dial(contact);
    f.screen.cancelCall();
    assert.equal(f.screen.screen, 'contacts');
    assert.equal(f.controller.releases, 1);
    f.ready.resolve(); await dialing;
    assert.deepEqual(f.sent, []);
    await f.screen.dial(contact);
    assert.deepEqual(f.sent, [{method: 'call.start', user_id: 1}]);
    f.screen.halt();
});

test('cancel after requesting a call hangs up once before the id and blocks a competing dial until disposal', async () => {
    const f = fixture(); f.ready.resolve(); await f.screen.dial(contact);
    f.screen.cancelCall();
    f.screen.cancelCall();
    assert.equal(f.screen.dial(contact), undefined);
    f.screen.event({event: 'call', call_id: 8, outgoing: true, state: 'callStatePending'});
    f.screen.event({event: 'call', call_id: 8, outgoing: true, state: 'callStateHangingUp'});
    assert.deepEqual(f.sent.slice(1), [{method: 'call.hangup', call_id: undefined}]);
    assert.equal(f.screen.call, null);
    f.screen.event({event: 'call', call_id: 8, outgoing: true, state: 'callStateDiscarded'});
    await f.screen.dial(contact);
    assert.equal(f.sent.filter(v => v.method === 'call.start').length, 2);
    f.screen.halt();
});

test('camera preparation failure stops dialing and keeps a retryable explanation on screen', async () => {
    const f = fixture(), dialing = f.screen.dial(contact);
    f.ready.reject(Error('camera_no_frames')); await dialing;
    assert.equal(f.screen.screen, 'incoming');
    assert.equal(f.components.get('callerSub').text, 'Call media unavailable');
    assert.equal(f.components.get('failureRetry').display.visible, true);
    assert.ok(f.logs.some(v => v.includes('camera_no_frames')));
    assert.equal(f.screen.callTone.current, null);
    assert.equal(f.controller.releases, 1);
    assert.deepEqual(f.sent, []);
    f.screen.halt();
});

test('a fast discard explains the outcome, retries the selected contact, and offers a way back', async () => {
    const f = fixture(); f.ready.resolve(); await f.screen.dial(contact);
    const state = {event: 'call', outgoing: true, call_id: 8, name: 'Alex'};
    f.screen.event({...state, state: 'callStatePending'});
    f.screen.event({...state, state: 'callStateDiscarded', discard_reason: 'declined_or_busy'});
    assert.equal(f.components.get('callerSub').text, 'Call declined or contact busy');
    assert.equal(f.components.get('cancel').display.visible, false);
    assert.equal(f.screen.isInterruptible, true);
    assert.equal(f.screen.callTone.current, null);
    f.components.get('failureRetry').action.data.callback();
    await Promise.resolve();
    assert.equal(f.components.get('callerSub').text, 'Calling…');
    assert.deepEqual(f.sent, [{method: 'call.start', user_id: 1}, {method: 'call.start', user_id: 1}]);
    f.screen.event({...state, call_id: 9, state: 'callStateDiscarded'});
    assert.equal(f.components.get('callerSub').text, 'Call ended before connecting');
    f.components.get('failureBack').action.data.callback();
    assert.equal(f.screen.screen, 'contacts');
    f.screen.halt();
});

test('an unrelated request error leaves a dial alone, while a create error shows the failure', async () => {
    const f = fixture(); f.ready.resolve(); await f.screen.dial(contact);
    f.screen.event({event: 'error', operation: 'discard_call'});
    assert.equal(f.components.get('callerSub').text, 'Calling…');
    assert.equal(f.controller.releases, 0);
    f.screen.event({event: 'error', operation: 'create_call', reason: 'contact_unavailable'});
    assert.equal(f.components.get('callerSub').text, 'Contact unavailable for video calls');
    assert.equal(f.controller.releases, 1);
    f.screen.halt();
});

test('a transport failure after Telegram Ready still offers retry until media has established', async () => {
    for (const established of [false, true]) {
        const f = fixture(); f.ready.resolve(); await f.screen.dial(contact);
        const call = {event: 'call', outgoing: true, call_id: 8, name: 'Alex'};
        f.screen.event({...call, state: 'callStatePending'});
        f.screen.event({...call, state: 'callStateReady'});
        if (established) f.screen.event({event: 'media', state: 'established'});
        f.screen.event({event: 'media', state: 'failed'});
        f.screen.event({...call, state: 'callStateDiscarded'});
        assert.equal(f.screen.screen, established ? 'contacts' : 'incoming');
        if (!established) assert.equal(f.components.get('callerSub').text, 'Call connection lost');
        f.screen.halt();
    }
});

test('swiping out releases a later preparation result without dialing before the close callback', async () => {
    const f = fixture(), dialing = f.screen.dial(contact);
    f.screen.exit = () => {};
    f.screen.leave();
    f.ready.resolve(); await dialing;
    assert.deepEqual(f.sent, []);
    assert.equal(f.controller.releases, 1);
    f.screen.halt();
});

test('authorization loss clears an active call, video mode and tracking', async () => {
    const f = fixture(), tracking = [];
    f.controller.setTracking = (on) => { tracking.push(on); return Promise.resolve(on); };
    f.ready.resolve(); await f.screen.dial(contact);
    f.screen.event({event: 'call', outgoing: true, call_id: 8, name: 'Alex', state: 'callStateReady'});
    f.screen.event({event: 'authorization', state: 'qr', link: 'tg://fixture'});
    assert.equal(f.screen.screen, 'signin');
    assert.equal(f.screen.call, null);
    assert.equal(f.screen.isInterruptible, true);
    assert.equal(f.controller.releases, 1);
    assert.deepEqual(tracking, [true, false]);
    f.screen.halt();
});

test('authorization loss during preparation invalidates the dial before devices report ready', async () => {
    const f = fixture(), dialing = f.screen.dial(contact);
    f.screen.event({event: 'authorization', state: 'password'});
    f.ready.resolve(); await dialing;
    assert.deepEqual(f.sent, []);
    assert.equal(f.controller.releases, 1);
    assert.equal(f.screen.screen, 'password');
    f.screen.halt();
});

test('declining an incoming call during preparation prevents a late accept', async () => {
    const f = fixture(), call = {event: 'call', call_id: 9, outgoing: false, state: 'callStatePending'};
    f.screen.event(call);
    const preparing = f.screen.prepareCall(call, () => f.controller.send({method: 'call.accept', call_id: 9}));
    assert.equal(f.components.get('decline').display.visible, true);
    assert.equal(f.components.get('accept').display.visible, false);
    f.screen.cancelCall(); f.ready.resolve(); await preparing;
    assert.deepEqual(f.sent, [{method: 'call.hangup', call_id: 9}]);
    f.screen.event({...call, state: 'callStateReady'});
    f.screen.event({...call, state: 'callStateHangingUp'});
    f.screen.cancelCall();
    assert.equal(f.screen.callStarted, 0, 'a late answer cannot revive a declined call');
    assert.deepEqual(f.sent, [{method: 'call.hangup', call_id: 9}]);
    f.screen.halt();
});

test('close during preparation cancels late completion and a late sound decode cannot resume dialing', async () => {
    const f = fixture(), dialing = f.screen.dial(contact), first = f.tones[0];
    f.screen.halt();
    assert.ok(first.stopped);
    assert.equal(first.removed, 0, 'pending SDK decode must retain its target');
    f.screen.callTone.start();
    first.loaded();
    assert.equal(first.removed, 1);
    assert.equal(f.tones[1].removed, 0, 'old decode cannot remove a new call sound');
    f.screen.halt(); f.tones[1].loaded();
    f.ready.resolve(); await dialing;
    assert.deepEqual(f.sent, []);
});

test('missing stock sound is logged and never prevents call preparation', () => {
    const f = fixture(), tone = new CallTone({sound: {add() { throw Error('missing_asset'); }, remove() {}}}, {warn(v) { f.logs.push(v); }});
    assert.doesNotThrow(() => tone.start());
    assert.equal(tone.current, null);
    assert.ok(f.logs.some(v => v.includes('missing_asset')));
});

test('swiping away shows Closing with the loader and ignores late authorization states without logging out', () => {
    const f = fixture(), exits = [];
    f.screen.exit = options => exits.push(options);
    f.screen.leave();
    assert.equal(f.screen.screen, 'waiting');
    assert.equal(f.components.get('waiting').text, 'Closing…');
    assert.equal(f.components.get('loading').display.visible, true);
    f.screen.event({event: 'authorization', state: 'logging_out'});
    f.screen.event({event: 'signed_out'});
    assert.equal(f.components.get('waiting').text, 'Closing…');
    assert.deepEqual(exits, [{noElementsOfSurprise: true}]);
    assert.deepEqual(f.sent, []);
});

test('close keeps its loader visible throughout cleanup and never requests logout', async () => {
    const f = fixture(), gate = deferred();
    f.controller.close = () => gate.promise;
    Object.assign(f.jibo.face.views, {currentView: f.screen.view, viewStackLength: 2, TRANSITION: {OUT: 'out'},
        changeView(options, done) { done(); }});
    Object.assign(f.screen.view, {state: 'opened'});
    const closed = new Promise((resolve, reject) => f.screen.close(error => error ? reject(error) : resolve()));
    assert.equal(f.screen.state, 'closing');
    assert.equal(f.components.get('waiting').text, 'Closing…');
    assert.equal(f.components.get('loading').display.visible, true);
    f.screen.event({event: 'authorization', state: 'closed'});
    assert.equal(f.components.get('waiting').text, 'Closing…');
    gate.resolve(); await closed;
    assert.deepEqual(f.sent, []);
    assert.equal(f.screen.view, null);
});

// A minimal texture fixture exercises call state and ownership. The private
// browser check separately verifies the actual PIXI transforms and pixels.
function videoFixture() {
    const f = fixture(), textures = [];
    class Texture {
        constructor(base, frame) { this.baseTexture = base; this.frame = frame; this.destroyed = 0; textures.push(this); }
        destroy() { ++this.destroyed; }
        static fromCanvas(canvas) {
            const base = {width: canvas.width, height: canvas.height,
                update() { this.width = canvas.width; this.height = canvas.height; }};
            return new Texture(base);
        }
    }
    class Sprite {
        constructor(texture) { this.texture = texture; this.anchor = {set() {}}; this.position = {set(x,y) { this.x=x; this.y=y; }}; }
        destroy() { this.destroyed = true; }
    }
    global.PIXI = {Texture, Sprite, Rectangle: class {constructor(x,y,width,height) { Object.assign(this,{x,y,width,height}); }}};
    f.screen.view.stage = {addChildAt() {}};
    f.screen.event({event: 'call', call_id: 15, name: 'Alex', state: 'callStateReady'});
    return {...f, textures};
}

test('upright frames pick the layout in Automatic; the orientation button cycles and saves a fixed layout without touching call media', () => {
    const before = global.PIXI;
    try {
        const f = videoFixture(), canvas = {width: 360, height: 480};
        const shown = () => ['Auto', 'Landscape', 'Portrait'].filter(m => f.components.get((f.screen.screen === 'landscape' ? 'l' : '') + 'orientation' + m).display.visible);
        assert.equal(f.screen.screen, 'portrait');
        assert.deepEqual(shown(), ['Auto']);
        f.screen.videoFrame(canvas);
        assert.equal(f.screen.screen, 'portrait');
        const sent = [...f.sent];
        f.screen.cycleOrientation();
        assert.equal(f.controller.settings.orientation, 'landscape');
        assert.equal(f.screen.screen, 'landscape'); assert.deepEqual(shown(), ['Landscape']);
        // The whole portrait picture, inside the landscape box.
        assert.equal(f.screen.videoSprite.height, 504); assert.equal(f.screen.videoSprite.width, 378);
        f.screen.cycleOrientation();
        assert.equal(f.controller.settings.orientation, 'portrait');
        assert.equal(f.screen.screen, 'portrait'); assert.deepEqual(shown(), ['Portrait']);
        assert.equal(f.components.get('orientation-text').text, 'Portrait');
        f.screen.cycleOrientation();
        assert.equal(f.controller.settings.orientation, 'auto');
        assert.deepEqual(f.saved, [['orientation', 'landscape'], ['orientation', 'portrait'], ['orientation', 'auto']]);
        assert.deepEqual(f.sent, sent);
        assert.equal(f.controller.releases, 0);
        f.screen.event({event: 'call', call_id: 15, state: 'callStateDiscarded'});
        assert.ok(f.textures.every(t => t.destroyed === 1));
        assert.equal(f.screen.videoCanvas, null);
        f.screen.halt();
    } finally { global.PIXI = before; }
});

test('a fixed orientation holds across frame sizes, canvases and calls, and late frames are ignored', () => {
    const before = global.PIXI;
    try {
        const f = videoFixture(), canvas = {width: 640, height: 480};
        f.screen.videoFrame(canvas);
        assert.equal(f.screen.screen, 'landscape');
        f.screen.cycleOrientation(); f.screen.cycleOrientation();
        assert.equal(f.screen.screen, 'portrait');
        canvas.width = 480; canvas.height = 360; f.screen.videoFrame(canvas);
        f.screen.videoFrame({width: 320, height: 240});
        assert.equal(f.screen.screen, 'portrait');
        const image = f.screen.videoCanvas, crop = f.screen.videoCrop;
        f.screen.cancelCall(); f.screen.videoFrame(canvas);
        assert.equal(f.screen.videoCanvas, image); assert.equal(f.screen.videoCrop, crop);
        f.screen.event({event: 'call', call_id: 15, state: 'callStateDiscarded'});
        f.screen.videoFrame(canvas); assert.equal(f.screen.videoSprite, null);
        f.screen.event({event: 'call', call_id: 16, state: 'callStateReady'});
        assert.equal(f.screen.screen, 'portrait');
        f.screen.videoFrame(canvas); assert.equal(f.screen.screen, 'portrait');
        f.screen.cycleOrientation();
        assert.equal(f.screen.screen, 'landscape');
        f.screen.leaving = true; const count = f.textures.length;
        f.screen.videoFrame({width: 360, height: 480}); f.screen.cycleOrientation();
        assert.equal(f.controller.settings.orientation, 'auto'); assert.equal(f.textures.length, count);
        f.screen.disposeVideo(); f.screen.halt();
    } finally { global.PIXI = before; }
});

test('settings show the saved choices and change them', () => {
    const f = fixture(), visible = id => f.components.get(id).display.visible;
    f.screen.state = 'settings'; f.screen.render();
    assert.equal(f.screen.screen, 'settings');
    assert.equal(visible('background'), true); assert.equal(visible('backgroundOn'), false);
    assert.equal(f.components.get('background-text').text, 'Ring when closed: off');
    assert.equal(f.components.get('message').text, 'Calls only ring while TeleJibo is open');
    assert.equal(visible('message'), true);
    assert.equal(visible('videoModeAuto'), true); assert.equal(visible('videoModeLandscape'), false);
    assert.equal(f.components.get('videoMode-text').text, 'Orientation: automatic');
    assert.equal(f.components.get('selfView'), undefined, 'the self view is not a setting');
    f.screen.choose('background', !f.screen.setting('background'));
    assert.equal(f.controller.settings.background, true);
    assert.equal(visible('background'), false); assert.equal(visible('backgroundOn'), true);
    assert.equal(f.components.get('background-text').text, 'Ring when closed: on');
    assert.equal(f.components.get('message').text, 'Calls ring even when TeleJibo is closed');
    f.screen.cycleOrientation();
    assert.equal(visible('videoModeLandscape'), true); assert.equal(visible('videoModeAuto'), false);
    assert.equal(f.components.get('videoMode-text').text, 'Orientation: landscape');
    assert.deepEqual(f.saved, [['background', true], ['orientation', 'landscape']]);
});

test('the self view shows in a corner during a call, a tap hides it for that call, and it goes with the call', () => {
    const before = global.PIXI;
    try {
        const f = videoFixture(), added = [];
        f.screen.decor = {slots: [], video: {addChild(sprite) { added.push(sprite); }}};
        const canvas = {width: 208, height: 117};
        f.screen.selfFrame(canvas);
        assert.ok(f.screen.selfSprite); assert.equal(added.length, 1);
        f.screen.selfFrame(canvas); assert.equal(added.length, 1, 'one sprite, updated in place');
        f.screen.hideSelf();
        assert.equal(f.screen.selfSprite, null);
        assert.deepEqual(f.saved, [['selfView', false]], 'the media stop the picture; nothing is saved to settings');
        assert.equal(f.controller.settings.selfView, undefined);
        f.screen.selfFrame(canvas); assert.ok(f.screen.selfSprite);
        f.screen.selfFrame(null); assert.equal(f.screen.selfSprite, null);
        f.screen.selfFrame(canvas);
        f.screen.event({event: 'call', call_id: 15, state: 'callStateDiscarded'});
        assert.equal(f.screen.selfSprite, null);
        f.screen.selfFrame(canvas); assert.equal(f.screen.selfSprite, null, 'no picture without a call');
        f.screen.decor = null; f.screen.halt();
    } finally { global.PIXI = before; }
});

test('the SDK edge border is off over a call and back on for the other screens', () => {
    const before = global.PIXI;
    try {
        const f = videoFixture();
        f.screen.videoFrame({width: 360, height: 640});
        assert.equal(f.screen.screen, 'portrait'); assert.equal(f.jibo.face.views.borderVisible, false);
        f.screen.videoFrame({width: 640, height: 360});
        assert.equal(f.screen.screen, 'landscape'); assert.equal(f.jibo.face.views.borderVisible, false);
        f.screen.event({event: 'call', call_id: 15, state: 'callStateDiscarded'});
        assert.notEqual(f.screen.screen, 'portrait'); assert.notEqual(f.screen.screen, 'landscape');
        assert.equal(f.jibo.face.views.borderVisible, true);
        f.screen.disposeVideo(); f.screen.halt();
    } finally { global.PIXI = before; }
});

test('a start cancelled by quick off and on taps does not turn the button off, and the call end always stops tracking', async () => {
    const f = fixture(), answers = [], calls = [];
    f.controller.setTracking = (on) => { calls.push(on); const d = deferred(); answers.push(d); return d.promise; };
    f.screen.event({event: 'call', call_id: 21, name: 'Alex', state: 'callStateReady'});
    f.screen.look(false, 'button');
    f.screen.look(true, 'button');
    answers[0].resolve(false);           // the first start, cancelled by the off tap
    answers[1].resolve(false); answers[2].resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.screen.tracking, true);
    assert.equal(f.screen.message, '');
    f.screen.tracking = false;           // even when the button shows off, the end still stops it
    f.screen.event({event: 'call', call_id: 21, name: 'Alex', state: 'callStateDiscarded'});
    assert.deepEqual(calls, [true, false, true, false]);
    f.screen.halt();
});

test('a skill that thinks a call is running still lets BEam take its own exit', () => {
    const f = fixture(), exits = [], seen = [];
    f.screen.exit = options => { seen.push(f.screen.isInterruptible); exits.push(options); };
    f.screen.call = {call_id: 5};
    assert.equal(f.screen.isInterruptible, false, 'Hey Jibo does not take over a call');
    f.screen.leave();
    assert.deepEqual(seen, [true], 'BEam denies the exit of a busy skill: it is not busy while leaving');
    assert.equal(exits.length, 1);
    f.screen.halt();
});

test('a swipe asks BEam to exit again while leaving, until BEam has started to close the skill', () => {
    const f = fixture(), exits = [];
    f.screen.exit = options => exits.push(options);
    f.screen.leave(); f.screen.leave();
    assert.equal(exits.length, 2, 'BEam may have ignored the first request');
    f.screen.closing = {}; f.screen.leave();
    assert.equal(exits.length, 2, 'nothing more once the skill is closing');
    f.screen.halt();
});

test('"video call Anna" while TeleJibo is open looks for Anna, unless a call is under way', () => {
    const f = fixture();
    f.screen.open({asr: {text: 'video call Anna'}});
    assert.equal(f.screen.search.name, 'anna'); assert.equal(f.screen.search.offset, 0, 'the search starts at the first page');
    assert.deepEqual(f.sent, [{method: 'contacts', offset: 0}]);
    f.screen.open({asr: {text: 'open telejibo'}});
    assert.equal(f.sent.length, 1, 'no name, nothing to look for');
    const busy = fixture(); busy.screen.pendingCall = {user_id: 1, name: 'Alex', outgoing: true};
    busy.screen.open({asr: {text: 'video call Anna'}});
    assert.deepEqual(busy.sent, [], 'a call in progress is not disturbed');
    f.screen.halt(); busy.screen.halt();
});

test('a quiet minute on the contacts screen leaves like a swipe down; a touch starts the minute again', t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const f = fixture(), exits = [];
    f.screen.exit = options => exits.push(options);
    f.screen.render();
    t.mock.timers.tick(59000); assert.equal(exits.length, 0);
    f.screen.onPan({isFinal: true});
    t.mock.timers.tick(59000); assert.equal(exits.length, 0, 'a swipe on the contacts moved the end');
    t.mock.timers.tick(1000);
    assert.deepEqual(exits, [{noElementsOfSurprise: true}]);
    assert.equal(f.screen.leaving, true);
    t.mock.timers.tick(600000); assert.equal(exits.length, 1, 'once');
});

test('the minute runs on the contacts screen only: not in settings, a call or a question, and not after a close', t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const f = fixture(), exits = [];
    f.screen.exit = options => exits.push(options);
    f.screen.state = 'settings'; f.screen.render();
    t.mock.timers.tick(300000); assert.equal(exits.length, 0, 'settings');
    f.screen.state = 'ready'; f.screen.render();
    t.mock.timers.tick(30000);
    f.screen.confirm = {name: 'Alex'}; f.screen.render();
    t.mock.timers.tick(300000); assert.equal(exits.length, 0, 'a contact to confirm');
    f.screen.confirm = null; f.screen.render();
    t.mock.timers.tick(59000); assert.equal(exits.length, 0, 'back on the contacts the minute is new');
    f.screen.pendingCall = {user_id: 1, name: 'Alex', outgoing: true}; f.screen.render();
    t.mock.timers.tick(300000); assert.equal(exits.length, 0, 'a call being set up');
    f.screen.pendingCall = null; f.screen.render();
    t.mock.timers.tick(59000); assert.equal(exits.length, 0);
    f.screen.halt();
    t.mock.timers.tick(300000); assert.equal(exits.length, 0, 'halted');
});

test('a close whose media release fails still takes the view off the face', async () => {
    const f = fixture(), removed = [], view = f.screen.view;
    f.controller.close = () => Promise.reject(Error('helper_stop_failed'));
    const views = f.jibo.face.views;
    Object.assign(views, {currentView: view, viewStackLength: 1, TRANSITION: {OUT: 'out'},
        changeView(options, done) { removed.push(options.remove); done(); }});
    await new Promise(resolve => f.screen.close(resolve));
    assert.deepEqual(removed, [true]);
    assert.equal(f.screen.view, null);
    assert.ok(f.logs.some(line => /helper_stop_failed/.test(line)));
});

test('a tap on a contact restarts the minute, and a covered view waits another minute instead of leaving', t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const f = fixture(), exits = [];
    f.screen.exit = options => exits.push(options);
    f.screen.page = {users: [{id: 1, name: 'Alex', available: false}], offset: 0, total: 1};
    f.screen.render();
    t.mock.timers.tick(50000);
    f.components.get('contact0').action.data.callback();
    t.mock.timers.tick(59000); assert.equal(exits.length, 0, 'the tap moved the end');
    f.screen.active = () => false;
    t.mock.timers.tick(1000); assert.equal(exits.length, 0, 'covered by a Hey Jibo turn');
    f.screen.active = () => true;
    t.mock.timers.tick(59000); assert.equal(exits.length, 0);
    t.mock.timers.tick(1000); assert.equal(exits.length, 1);
});
