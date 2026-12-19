// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// The face UI in the classic Jibo style: stock Labels and ActionButtons on black, with
// contact circles, the QR plate and video painted by art.js. Geometry, colours and copy
// live in layout.js. No DOM/chat UI, photo downloads, payload logs or media persistence.
var path = require('path');
var layout = require('./layout'), createArt = require('./art'), createLog = require('./log'), CallTone = require('./call-tone');
var settings = require('./settings'), voice = require('./voice'), createIdle = require('./idle');
var C = layout.color, T = layout.text, B = layout.buttons;

var STOCK_ICON = function (name) { return 'core://resources/actionIcons/' + name + '.png'; };
var OWN_ICON = function (name) { return path.join(__dirname, '..', 'resources', 'icons', name + '.png'); };
// In-call controls: [id, icon, colours when off, colours when engaged (null: no toggle)].
var CALL = {
    mute: ['mute', STOCK_ICON('mic'), B.neutral, B.engaged],
    camera: ['camera', OWN_ICON('video'), B.neutral, B.accent],
    tracking: ['tracking', STOCK_ICON('face'), B.neutral, B.accent],
    hangup: ['hangup', STOCK_ICON('cancel'), B.decline, null]
};
// One button per video orientation, in one place; render shows the current one.
var ORIENTATION_ICON = {auto: OWN_ICON('rotate'), landscape: OWN_ICON('landscape'), portrait: OWN_ICON('portrait')};
// ms to wait for a contacts page's names before judging what has come.
var PAGE_WAIT = 5000;
// ms of nobody touching the contacts screen before TeleJibo gives Jibo back.
var IDLE_CLOSE = 60000;
function capital(value) { return value.charAt(0).toUpperCase() + value.slice(1); }
function callFailure(value) {
    if (value.discard_reason === 'declined_or_busy') return T.callDeclined;
    if (value.discard_reason === 'missed') return T.callMissed;
    if (value.discard_reason === 'disconnected') return T.callDisconnected;
    if (value.code === 4005000) return T.callTimedOut;
    return T.callNotConnected;
}

module.exports = function createScreen(jibo, BeSkill, controller, qrFactory) {
    var microphoneEnabled = controller.microphoneEnabled !== false;
    function frame(fn) { return typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : setTimeout(fn, layout.contacts.spring.step); }
    return class TeleJiboScreen extends BeSkill {
        constructor() {
            super(...arguments);
            this.diagnostics = createLog(this.log);
            this.view = null; this.state = 'starting'; this.page = {offset: 0, total: 0, users: []};
            this.call = null; this.password = ''; this.shift = false; this.symbols = false;
            this.groups = {}; this.labels = {}; this.fills = {}; this.sliding = []; this.cache = new Map();
            this.message = ''; this.muted = !microphoneEnabled; this.camera = false; this.tracking = false; this.qr = null; this.closing = null;
            this.mediaState = 'connecting'; this.screen = null; this.callStarted = 0; this.clock = null; this.preparing = false;
            this.pendingCall = null; this.preparation = null; this.canceling = false; this.outgoingRequest = false;
            this.dialContact = null; this.failedCall = null;
            var self = this;
            this.idle = createIdle({ms: IDLE_CLOSE, onIdle: function () {
                if (self.screen !== 'contacts' || self.leaving || self.closing) return;
                // Covered by a "Hey Jibo" turn or a transition: the person is busy with Jibo, so wait another minute.
                if (!self.active()) { self.idle.watch(true); return; }
                self.leave();
            }});
            this.callTone = new CallTone(jibo, this.diagnostics);
            // An incoming call rings until it is answered, declined or gone.
            this.ringTone = new CallTone(jibo, this.diagnostics, {src: 'jibo-anim-db-animations://audio/device/ds_double_pulse_01.m4a', volume: 0.7});
            this.missed = null;
            // Voice: the name asked for at launch, the search for it, and the contact awaiting a yes.
            this.spoken = ''; this.search = null; this.confirm = null; this.notice = '';
            this.listener = new voice.Listener(jibo, this.diagnostics); this.listening = null;
            this.avatars = new Map(); this.serial = 0; this.art = null; this.decor = null;
            this.videoSprite = null; this.videoTexture = null; this.videoCrop = null; this.videoCanvas = null; this.videoMode = null; this.videoSize = '';
            this.selfSprite = null; this.selfTexture = null; this.selfCanvas = null;
            // Contacts paging: strip offset in px, the finger's drag, the spring and a requested page.
            this.slide = {x: 0, velocity: 0, target: 0}; this.dragging = null; this.animation = null; this.turning = null; this.pan = null;
        }
        // BEam holds lower-priority switches (idle, proactive) back while this is false. Our own exit
        // is always allowed: BEam would refuse it while a call is still recorded (D47).
        get isInterruptible() { return this.leaving || !this.call && !this.pendingCall; }
        active() {
            var views = jibo.face.views;
            return !!this.view && !this.closing && views.currentView === this.view && this.view.state !== 'destroyed' &&
                !this.view.inputLocked && !(views._viewProcess && views._viewProcess.active);
        }
        // Taps are ignored while the contact pages move.
        moving() { return !!(this.dragging || this.animation || this.turning); }
        // result: what opened the skill. "Hey Jibo, video call Anna" carries the name.
        open(result) {
            if (this.view) { this.again(result); return; }
            this.closing = null; this.state = 'starting'; this.message = '';
            this.canceling = false; this.outgoingRequest = false;
            this.dropSearch(); this.spoken = voice.callee(result && result.asr && result.asr.text); this.confirm = null; this.notice = '';
            var self = this, views = jibo.face.views;
            if (!views || !views.createView || !views.changeView || !global.PIXI) { this.exit({noElementsOfSurprise: true}); return; }
            this.view = views.createView('View', this.config(views));
            // Ours owns live callbacks and helper state: never rebuild it from a snapshot.
            this.view.viewStateStacked = true;
            this.view.addAction(views.ActionData.CALLBACK, {callback: function () { self.leave(); }}, true, false, views.GESTURE.SWIPE_DOWN);
            views.changeView({addView: this.view, transitionOpen: views.TRANSITION.IN, transitionClose: views.TRANSITION.OUT},
                function () { controller.opened(self); self.render(); },
                function () { self.leave(); }, function () { self.decorate(); self.render(); });
        }
        // "Hey Jibo, video call Anna" while TeleJibo is already open: look for Anna. Only the contacts
        // screen takes it; sign-in, settings and a call in any stage ignore it.
        again(result) {
            var name = voice.callee(result && result.asr && result.asr.text);
            if (!name || this.state !== 'ready' || this.call || this.pendingCall || this.preparing || this.failedCall || this.closing || this.leaving) return;
            this.dropSearch(); this.confirm = null; this.notice = '';
            // Own search from page 0, so a page the person had swiped to cannot start it later on.
            this.search = {name: name, best: null, pages: 0, offset: 0, timer: null, last: null};
            if (!controller.send({method: 'contacts', offset: 0})) { this.dropSearch(); this.notice = T.retry; }
            this.render();
        }
        leave() {
            // Asked again by a swipe: BEam may have ignored the first exit, and a second changes nothing.
            if (this.leaving) { if (!this.closing) this.exit({noElementsOfSurprise: true}); return; }
            this.leaving = true; this.message = ''; this.render();
            this.exit({noElementsOfSurprise: true});
        }
        releasePreparation() {
            this.preparation = null; this.preparing = false;
            controller.releaseMedia().catch(function (error) { this.diagnostics.error('media cleanup: ' + (error.message || error)); }.bind(this));
        }
        prepareCall(target, go) {
            if (this.preparing || this.closing) return;
            var self = this, attempt = this.preparation = {};
            this.preparing = true; this.render();
            return controller.prepareMedia().then(function () {
                if (self.preparation !== attempt || self.closing) return;
                if (self.leaving) { self.releasePreparation(); return; }
                self.preparation = null; self.preparing = false;
                if (self.pendingCall === target || self.call && self.call.call_id === target.call_id) go();
                else self.releasePreparation();
                self.render();
            }, function (error) {
                if (self.preparation !== attempt) return;
                if (self.leaving) { self.releasePreparation(); return; }
                self.diagnostics.error('call preparation failed: ' + (error && (error.code || error.message) || error));
                self.failDial(T.mediaUnavailable);
                self.cancelCall();
            });
        }
        dial(contact) {
            if (!contact || !contact.available || this.call || this.pendingCall || this.outgoingRequest || this.closing || this.leaving) return;
            this.message = ''; this.canceling = false; this.missed = null; this.notice = ''; this.confirm = null;
            this.dialContact = contact; this.failedCall = null;
            var self = this, pending = this.pendingCall = {user_id: contact.id, name: contact.name, outgoing: true};
            this.disposeVideo();
            return this.prepareCall(pending, function () {
                self.outgoingRequest = controller.send({method: 'call.start', user_id: contact.id});
                if (!self.outgoingRequest) {
                    self.failDial(T.callNotConnected);
                    self.pendingCall = null; self.releasePreparation();
                }
            });
        }
        failDial(message) {
            if (this.dialContact) this.failedCall = {contact: this.dialContact, message: message};
            this.dialContact = null;
        }
        mediaLost() {
            this.failDial(T.mediaUnavailable);
            this.cancelCall();
        }
        clearCall() {
            this.call = null; this.callStarted = 0; this.disposeVideo();
            this.tracking = false; controller.setTracking(false);
        }
        clearAuthorization() {
            if (this.call || this.pendingCall || this.preparing || this.outgoingRequest) {
                this.releasePreparation();
                this.clearCall();
            }
            this.pendingCall = null; this.outgoingRequest = false; this.canceling = false;
            this.dialContact = null; this.failedCall = null;
        }
        cancelCall() {
            if (this.confirm && !this.call && !this.pendingCall) { this.confirm = null; this.render(); return; }
            if (this.canceling) return;
            this.dialContact = null;
            this.canceling = !!(this.call || this.outgoingRequest);
            this.callTone.stop();
            if (this.canceling) controller.hangup(this.call ? this.call.call_id : undefined);
            if (this.pendingCall || this.preparing) { this.pendingCall = null; this.releasePreparation(); }
            this.render();
        }
        event(value) {
            // Closing retains the account. Late helper states must not replace
            // its screen with sign-out text or restart a call's controls.
            if (this.leaving || this.closing) return;
            if (value.event === 'authorization') {
                this.state = value.state; this.qr = value.state === 'qr' ? value.link : null; this.password = '';
                if (value.state === 'ready') controller.send({method: 'contacts', offset: 0});
                else this.clearAuthorization();
            } else if (value.event === 'contacts') { this.turned(value); this.found(value); }
            else if (value.event === 'avatar') { this.avatar(value.user_id, value.jpeg); return; }
            else if (value.event === 'media' && this.call && !this.canceling) {
                this.mediaState = value.state;
                if (value.state === 'established') this.dialContact = null;
                else if (value.state === 'failed') this.failDial(T.callDisconnected);
            }
            else if (value.event === 'call') {
                var ended = value.state === 'callStateDiscarded' || value.state === 'callStateError';
                // A canceled local dial may still produce a late Telegram call.
                if (this.canceling && (value.outgoing || this.call && this.call.call_id === value.call_id) && !ended) return;
                this.outgoingRequest = false;
                if (this.pendingCall && this.preparing) this.releasePreparation();
                this.pendingCall = null;
                if (!value.outgoing && !ended) { this.dialContact = null; this.failedCall = null; }
                // Each call starts with the configured microphone state and, once it is up, the
                // camera on too; the person can switch it off. A new call never shows the previous
                // call's last video frame.
                if (!this.call || this.call.call_id !== value.call_id) { this.muted = !microphoneEnabled; this.camera = false; this.mediaState = 'connecting'; this.message = ''; this.callStarted = 0; this.disposeVideo(); }
                // Head tracking, like the camera, is per call.
                this.call = value;
                if (value.state === 'callStateReady' && !this.callStarted) {
                    this.callStarted = Date.now();
                    if (!microphoneEnabled) controller.send({method: 'call.mute', enabled: true});
                    // The helper keeps its camera off until asked, and the buttons only appear now.
                    this.camera = true; controller.setCamera(true);
                    // Jibo's head follows the person in front of it during the call; the button turns it off.
                    this.look(true, 'default');
                }
                if (ended) {
                    if (value.outgoing && !this.canceling) this.failDial(callFailure(value));
                    if (this.preparing) this.releasePreparation();
                    this.canceling = false;
                    this.clearCall();
                }
            } else if (value.event === 'error') {
                if (value.operation === 'create_call' && this.outgoingRequest) {
                    this.failDial(value.reason === 'contact_unavailable' ? T.callUnavailable : callFailure(value));
                    this.outgoingRequest = false; this.canceling = false;
                    this.pendingCall = null; this.releasePreparation();
                } else if (value.operation === 'accept_call' && this.call && !this.call.outgoing && !this.callStarted) {
                    this.cancelCall();
                } else if (value.operation === 'media_start') {
                    this.failDial(T.mediaUnavailable);
                } else if (value.operation === 'contacts') {
                    if (this.search || this.spoken) { this.dropSearch(); this.notice = T.retry; }
                    if (this.turning) this.settle(0);
                }
            }
            else if (value.event === 'signed_out') { this.state = 'closed'; this.qr = null; this.clearAuthorization(); }
            this.render();
        }
        // The person asked for someone by name: look through the contact pages for the best fit,
        // then ask before calling. Nothing is dialled without a yes.
        found(value) {
            if (!this.spoken && !this.search) return;
            if (this.call || this.pendingCall) { this.dropSearch(); return; }
            var self = this, search = this.search || (this.search = {name: this.spoken, best: null, pages: 0, offset: value.offset, timer: null, last: null});
            this.spoken = '';
            // A page asked for before the search's own is not part of it.
            if (value.offset !== search.offset) return;
            // The helper sends a page before its names and availability are known, then again as
            // each contact is answered: judge it once complete, or with what came after a while.
            if (value.complete === false) {
                search.last = value;
                if (!search.timer) search.timer = setTimeout(function () {
                    search.timer = null;
                    if (self.search !== search || !search.last) return;
                    self.judge(search, search.last); self.render();
                }, PAGE_WAIT);
                return;
            }
            clearTimeout(search.timer); search.timer = null;
            this.judge(search, value);
        }
        judge(search, value) {
            search.last = null;
            var hit = voice.match(search.name, value.users);
            if (hit && (!search.best || hit.score > search.best.score)) search.best = hit;
            var more = value.offset + layout.contacts.perPage < value.total && ++search.pages < 20;
            if ((!search.best || search.best.score < 3) && more) { search.offset = value.offset + layout.contacts.perPage; controller.send({method: 'contacts', offset: search.offset}); return; }
            this.search = null;
            if (search.best && search.best.certain) this.confirm = search.best.contact;
            else this.notice = T.noContact + search.name;
            // Back to the first page behind the question.
            if (value.offset) controller.send({method: 'contacts', offset: 0});
        }
        dropSearch() {
            if (this.search) clearTimeout(this.search.timer);
            this.search = null; this.spoken = '';
        }
        answer() {
            var self = this, call = this.call;
            if (this.confirm && !call && !this.pendingCall) { var contact = this.confirm; this.confirm = null; this.dial(contact); return; }
            if (call && !call.outgoing && call.state === 'callStatePending' && !this.preparing) this.prepareCall(call, function () {
                if (self.call && self.call.call_id === call.call_id) controller.send({method: 'call.accept', call_id: call.call_id});
                else controller.releaseMedia();
            });
        }
        // Listen for a spoken yes or no while a question is on screen, and only then.
        hear(mode) {
            var self = this;
            if (mode === this.listening) return;
            this.listening = mode; this.listener.stop();
            if (!mode) return;
            this.listener.start(function (text) {
                var said = voice.decision(text, mode, self.confirm && self.confirm.name);
                if (!said || self.listening !== mode || !self.active()) return false;
                self.diagnostics.info('voice: heard', said, 'for', mode);
                if (said === 'yes') self.answer(); else self.cancelCall();
                return true;
            }, mode === 'ring' ? {turns: 8} : {turns: 2});
        }
        // Head tracking on or off for this call; if Jibo cannot start it the button falls back and says so.
        look(wanted, why) {
            var self = this, call = this.call && this.call.call_id;
            var request = this.lookRequest = (this.lookRequest || 0) + 1;
            this.diagnostics.info('call: tracking', why, '->', wanted ? 'on' : 'off');
            this.tracking = wanted; this.render();
            controller.setTracking(wanted).then(function (on) {
                // A later tap has decided since; a start it cancelled answers false and must not count.
                if (request !== self.lookRequest) return;
                if (!wanted || on || !self.call || self.call.call_id !== call) return;
                self.tracking = false; self.message = T.trackingUnavailable; self.render();
            });
        }
        config(views) {
            var self = this, components = [], L = layout;
            this.groups = {}; this.labels = {}; this.fills = {}; this.sliding = []; this.cache = new Map();
            function join(group, id) { (self.groups[group] || (self.groups[group] = [])).push(id); }
            function callback(fn) { return {type: views.ActionData.CALLBACK, data: {callback: function () { self.idle.poke(); if (self.active() && !self.moving()) fn(); }}}; }
            function label(group, id, text, x, y, size, width, options) {
                options = options || {};
                var align = options.align || 'center', fill = options.fill || C.text;
                join(group, id); self.labels[id] = text || ' '; self.fills[id] = fill;
                var style = {fontFamily: options.light ? L.font.body : L.font.title, fontSize: size, fill: fill, align: align, fontWeight: options.bold ? 'bold' : 'normal'};
                if (options.lines) { style.wordWrap = true; style.wordWrapWidth = width; style.lineHeight = options.line; }
                // Empty labels otherwise measure as "Sample" in the SDK fitter.
                components.push({type: 'Label', id: id, text: text || ' ', position: {x: x, y: y},
                    targetAnchor: {x: align === 'left' ? 0 : align === 'right' ? 1 : 0.5, y: options.lines ? 0 : 0.5},
                    bounds: {width: width, height: options.lines ? options.lines * options.line + size * 0.6 : size * 1.6}, style: style});
            }
            // Invisible hit area; its look is painted by art.js inside the button's display.
            function area(group, id, x, y, width, height, fn) {
                join(group, id);
                components.push({type: 'Button', id: id, assets: [], position: {x: x, y: y}, hitArea: {x: 0, y: 0, width: width, height: height}, action: callback(fn)});
            }
            // The SDK's own round gradient button, as in the stock skills.
            function action(group, id, icon, colors, x, y, size, fn) {
                join(group, id);
                var scale = L.actionScale(size);
                components.push({type: 'ActionButton', id: id, iconSrc: icon, colors: colors, position: {x: x, y: y},
                    transform: {scaleX: scale, scaleY: scale}, action: callback(fn)});
            }
            function caption(group, id, text, x, y, size, width) { label(group, id, text, x, y, size, width, {light: true}); }
            function hangup() { self.cancelCall(); }
            var actions = {
                mute: function () { if (!microphoneEnabled) return; self.muted = !self.muted; self.diagnostics.info('call: mute button -> microphone', self.muted ? 'muted' : 'on'); controller.send({method: 'call.mute', enabled: self.muted}); self.render(); },
                camera: function () { self.camera = !self.camera; controller.setCamera(self.camera); self.render(); },
                tracking: function () { self.look(!self.tracking, 'button'); },
                orientation: function () { self.cycleOrientation(); },
                hangup: hangup
            };

            var h = L.header, c = L.contacts;
            label('contacts', 'title', T.title, h.title.x, h.title.y, h.title.size, 600);
            action('contacts', 'settings', OWN_ICON('settings'), B.neutral, h.settings.x, h.settings.y, h.settings.size,
                function () { self.state = 'settings'; self.render(); });
            for (let index = 0; index < c.perPage; ++index) {
                var slot = L.slot(index), centre = slot.x + c.width / 2;
                area('contacts', 'contact' + index, slot.x, slot.y, slot.width, slot.height, function () {
                    self.dial(self.page.users[index]);
                });
                label('contacts', 'contact' + index + '-text', '', centre, slot.y + c.name.y, c.name.size, c.width - 16);
                self.sliding.push({id: 'contact' + index, x: slot.x}, {id: 'contact' + index + '-text', x: centre});
            }

            var s = L.settings, captionY = function (at) { return at.y + s.button + s.caption.gap; };
            label('settings', 'settingsTitle', T.settings, s.title.x, s.title.y, s.title.size, 600);
            var toggleBackground = function () { self.choose('background', !self.setting('background')); };
            action('settings', 'background', OWN_ICON('bell'), B.neutral, s.background.x, s.background.y, s.button, toggleBackground);
            action('settings', 'backgroundOn', OWN_ICON('bell'), B.accent, s.background.x, s.background.y, s.button, toggleBackground);
            caption('settings', 'background-text', T.backgroundOff, s.background.x + s.button / 2, captionY(s.background), s.caption.size, s.caption.width);
            settings.ORIENTATIONS.forEach(function (mode) {
                action('settings', 'videoMode' + capital(mode), ORIENTATION_ICON[mode], mode === 'auto' ? B.accent : B.neutral,
                    s.orientation.x, s.orientation.y, s.button, function () { self.cycleOrientation(); });
            });
            caption('settings', 'videoMode-text', '', s.orientation.x + s.button / 2, captionY(s.orientation), s.caption.size, s.caption.width);
            action('settings', 'signOut', STOCK_ICON('shutdown'), B.decline, s.signOut.x, s.signOut.y, s.button,
                function () { controller.send({method: 'logout'}); self.password = ''; self.qr = null; });
            caption('settings', 'signOut-text', T.signOut, s.signOut.x + s.button / 2, captionY(s.signOut), s.caption.size, s.caption.width);
            action('settings', 'back', STOCK_ICON('back'), B.neutral, s.back.x, s.back.y, s.button, function () { self.state = 'ready'; self.render(); });
            caption('settings', 'back-text', T.back, s.back.x + s.button / 2, captionY(s.back), s.caption.size, s.caption.width);

            var q = L.qr;
            label('signin', 'qrTitle', T.linkTitle, q.title.x, q.title.y, q.title.size, q.title.width, {align: 'left', bold: true});
            T.steps.forEach(function (step, index) {
                label('signin', 'step' + index, step, q.steps.textX, q.steps.top + index * (q.steps.line + q.steps.gap), q.steps.size, q.steps.width, {align: 'left', lines: 2, line: q.steps.line, light: true});
            });
            label('signin', 'waitingScan', T.waitingScan, q.waiting.x, q.waiting.y, q.waiting.size, 640, {align: 'left', fill: C.caption, light: true});

            var p = L.password;
            label('password', 'passwordTitle', T.passwordTitle, p.title.x, p.title.y, p.title.size, 900, {align: 'left', bold: true});
            label('password', 'password', '', p.field.x + p.field.width / 2, p.field.y + p.field.height / 2, p.field.size, p.field.width - 60);
            for (let i = 0; i < 40; ++i) {
                var key = L.key(i);
                area('password', 'key' + i, key.x, key.y, key.width, key.height, function () {
                    if (Buffer.byteLength(self.password) < 1000) self.password += self.characters()[i];
                    self.render();
                });
                label('password', 'key' + i + '-text', '', key.x + key.width / 2, key.y + key.height / 2, p.keys.size, key.width - 12);
            }
            var keyActions = {
                shift: function () { self.shift = !self.shift; self.render(); },
                symbols: function () { self.symbols = !self.symbols; self.render(); },
                delete: function () { self.password = Array.from(self.password).slice(0, -1).join(''); self.render(); },
                submit: function () { controller.send({method: 'login.password', password: self.password}); self.password = ''; self.render(); }
            };
            p.actions.items.forEach(function (item) {
                var id = item[0], x = item[1], width = item[2], accent = id === 'submit';
                area('password', id, x, p.actions.y, width, p.actions.height, keyActions[id]);
                label('password', id + '-text', T[id === 'delete' ? 'remove' : id], x + width / 2, p.actions.y + p.actions.height / 2, p.actions.size, width - 20,
                    {fill: accent ? '#000000' : C.text, bold: accent});
            });

            label('waiting', 'waiting', T.title, L.waiting.x, 454, L.waiting.size, L.waiting.width, {fill: C.muted, light: true});
            join('waiting', 'loading');
            components.push({type: 'Clip', id: 'loading', position: {x: 640, y: 310},
                assets: [{id: 'telejibo-loader', src: 'core://resources/buttons/loader.js', type: 'timeline', upload: true}]});

            var n = L.incoming;
            label('incoming', 'callerName', '', n.name.x, n.name.y, n.name.size, n.name.width, {bold: true});
            label('incoming', 'callerSub', '', n.sub.x, n.sub.y, n.sub.size, n.sub.width, {fill: C.muted, light: true});
            [['decline', n.decline, B.decline, 'cancel', T.decline, hangup],
             ['accept', n.accept, B.accept, 'ok', T.accept, function () { self.answer(); }],
             ['cancel', n.cancel, B.decline, 'cancel', T.cancel, hangup],
             ['failureBack', n.decline, B.neutral, 'back', T.back, function () { self.failedCall = null; self.render(); }],
             ['failureRetry', n.accept, B.accept, 'ok', T.tryAgain, function () {
                 if (self.failedCall) self.dial(self.failedCall.contact);
             }]].forEach(function (item) {
                var at = item[1];
                action('incoming', item[0], STOCK_ICON(item[3]), item[2], at.x, at.y, n.button, item[5]);
                caption('incoming', item[0] + '-text', item[4], at.x + n.button / 2, n.caption.y, n.caption.size, n.caption.width);
            });

            var o = L.portrait;
            label('portrait', 'pName', '', o.name.x, o.name.y, o.name.size, o.name.width, {align: 'left', bold: true});
            label('portrait', 'pKind', '', o.kind.x, o.kind.y, o.kind.size, o.kind.width, {align: 'left', fill: C.muted, light: true});
            label('portrait', 'pHint', '', o.hint.x, o.hint.y, o.hint.size, o.hint.width, {fill: C.caption, light: true});
            var a = L.landscape;
            label('landscape', 'lChip', '', a.chip.x + a.chip.padding, a.chip.y + a.chip.height / 2, a.chip.size, a.chip.maxWidth - 2 * a.chip.padding, {align: 'left'});
            // Toggles are two stock buttons in one place (off and engaged); render shows one.
            L.callButtons.forEach(function (name, index) {
                var spec = CALL[name];
                ['portrait', 'landscape'].forEach(function (mode) {
                    var at = L.rowButton(mode, index), prefix = mode === 'portrait' ? '' : 'l';
                    if (name === 'orientation') {
                        settings.ORIENTATIONS.forEach(function (choice) {
                            action(mode, prefix + name + capital(choice), ORIENTATION_ICON[choice], choice === 'auto' ? B.accent : B.neutral, at.x, at.y, at.size, actions[name]);
                        });
                        return;
                    }
                    action(mode, prefix + name, spec[1], spec[2], at.x, at.y, at.size, actions[name]);
                    if (spec[3]) action(mode, prefix + name + 'On', spec[1], spec[3], at.x, at.y, at.size, actions[name]);
                });
                var at = L.rowButton('portrait', index), r = o.row;
                caption('portrait', name + '-text', name === 'orientation' ? '' : T[name === 'hangup' ? 'end' : name], at.x + at.size / 2, at.y + at.size + r.captionGap + r.caption / 2,
                    r.caption * 0.8, at.size + r.gap + r.captionSpill);
            });

            // The own-camera picture is painted in the video layer; these are its tap areas.
            var v = L.selfView, hide = function () { if (self.selfSprite) self.hideSelf(); };
            area('portrait', 'selfTile', v.portrait.x, v.portrait.y, v.portrait.width, v.portrait.height, hide);
            area('landscape', 'lSelfTile', v.landscape.x, v.landscape.y, v.landscape.width, v.landscape.height, hide);

            // Last, so the message stays above every screen.
            label('base', 'message', '', layout.screen.width / 2, L.message.y.other, L.message.size, L.message.width, {fill: C.muted, light: true});
            return {viewConfig: {type: 'View', id: 'telejibo', category: 'gui', ignoreSwipeDown: true, transitionStageOnly: true}, componentConfigs: components};
        }
        characters() {
            var text = this.symbols ? "!@#$%^&*()-_=+[]{}\\|;:'\",.<>/?0123456789 " : '1234567890qwertyuiopasdfghjkl zxcvbnm,.?!';
            text = (text + '                                        ').slice(0, 40);
            return this.shift ? text.toUpperCase() : text;
        }
        component(id) {
            if (!this.cache.has(id)) this.cache.set(id, this.view.getComponentById(id));
            return this.cache.get(id);
        }
        show(id, visible) { var component = this.component(id); if (component && component.display) component.display.visible = visible; }
        decorate() { this.ensureDecor(); }
        // Painted layers sit below the SDK components: background, video, then per-screen shapes.
        ensureDecor() {
            var PIXI = global.PIXI, self = this;
            if (this.decor) return true;
            if (!this.view || !this.view.stage || !PIXI || !PIXI.Container || !PIXI.Sprite || typeof document === 'undefined') return false;
            var art = this.art = createArt(PIXI, document), L = layout, c = L.contacts;
            var layer = new PIXI.Container(), d = this.decor = {layer: layer, screens: {}, surfaces: [], slots: [], ghosts: [], keys: []};
            function sprite(parent, texture, x, y, width, height) {
                var item = new PIXI.Sprite(texture); item.position.set(x, y);
                if (width) { item.width = width; item.height = height; }
                parent.addChild(item); return item;
            }
            function group(name) { var item = new PIXI.Container(); layer.addChild(item); d.screens[name] = item; return item; }
            function surface(width, height) { var item = art.owned(width, height); d.surfaces.push(item); return item; }
            var background = new PIXI.Graphics(); background.beginFill(0x000000); background.drawRect(0, 0, L.screen.width, L.screen.height); background.endFill();
            layer.addChild(background);
            d.panel = sprite(layer, art.panel(L.portrait.video.width, L.portrait.video.height), L.portrait.video.x, L.portrait.video.y);
            d.video = new PIXI.Container(); layer.addChild(d.video);

            var contacts = group('contacts');
            [-1, 1].forEach(function (side) {
                for (var i = 0; i < c.perPage; ++i) {
                    var at = L.slot(i);
                    d.ghosts.push({side: side, index: i, x: at.x + side * c.pageWidth, sprite: sprite(contacts, art.ghost(), at.x + side * c.pageWidth, at.y)});
                }
            });
            d.track = sprite(contacts, art.pill(c.pager.width, c.pager.height, C.track), c.pager.x, c.pager.y);
            d.thumb = sprite(contacts, PIXI.Texture.EMPTY, c.pager.x, c.pager.y);
            for (var index = 0; index < c.perPage; ++index) {
                var tile = this.component('contact' + index);
                if (!tile || !tile.display) continue;
                var face = surface(c.avatar.size, c.avatar.size);
                tile.display.addChildAt(sprite(tile.display, face.texture, (c.width - c.avatar.size) / 2, c.avatar.top), 0);
                d.slots[index] = {face: face};
            }

            var signin = group('signin'), q = L.qr;
            d.badges = T.steps.map(function (_step, index) { return sprite(signin, art.badge(index + 1, q.steps.badge, q.steps.badgeSize), q.steps.x, 0); });
            sprite(signin, art.plate(), q.plate.x, q.plate.y);
            var inner = q.plate.size - 2 * q.plate.padding;
            d.qr = surface(inner, inner);
            sprite(signin, d.qr.texture, q.plate.x + q.plate.padding, q.plate.y + q.plate.padding);

            var p = L.password, keys = group('password');
            sprite(keys, art.box(p.field.width, p.field.height, 20, C.surface), p.field.x, p.field.y);
            for (var k = 0; k < 40; ++k) { var at = L.key(k); sprite(keys, art.box(at.width, at.height, 16, C.surface), at.x, at.y); }
            p.actions.items.forEach(function (item) {
                sprite(keys, art.box(item[2], p.actions.height, 16, item[0] === 'submit' ? C.accent : C.surface), item[1], p.actions.y);
            });

            // One caller photo, shared by the incoming and portrait screens.
            d.caller = surface(L.incoming.avatar.size, L.incoming.avatar.size);
            var n = L.incoming, o = L.portrait;
            sprite(group('incoming'), d.caller.texture, n.avatar.x - n.avatar.size / 2, n.avatar.y - n.avatar.size / 2);
            d.callerPortrait = sprite(group('portrait'), d.caller.texture, o.avatar.x - o.avatar.size / 2, o.avatar.y - o.avatar.size / 2, o.avatar.size, o.avatar.size);
            var landscape = group('landscape'), a = L.landscape;
            d.chip = surface(a.chip.maxWidth, a.chip.height); d.chipSprite = sprite(landscape, d.chip.texture, a.chip.x, a.chip.y);
            this.view.stage.addChildAt(layer, 0);
            return true;
        }
        avatar(id, jpeg) {
            if (!global.PIXI || typeof Image === 'undefined' || typeof jpeg !== 'string' || jpeg.length > 100000 || !/^[A-Za-z0-9+/]+=*$/.test(jpeg)) return;
            var self = this, image = new Image();
            image.onload = function () {
                if (self.closing || !self.view) return;
                self.avatars.delete(id);
                // A bounded cache: about ten pages of contacts.
                while (self.avatars.size >= 60) self.avatars.delete(self.avatars.keys().next().value);
                self.avatars.set(id, {image: image, serial: ++self.serial}); self.render();
            };
            image.src = 'data:image/jpeg;base64,' + jpeg;
        }
        paintFace(surface, id, name, initialsSize) {
            var photo = this.avatars.get(id);
            this.art.paintAvatar(surface, id + ':' + (photo ? 'photo' + photo.serial : name), photo && photo.image, layout.tone(id), layout.initials(name), initialsSize);
        }
        setting(name) { return (controller.settings || settings.DEFAULTS)[name]; }
        // A choice takes effect at once and is saved for the next time.
        choose(name, value) {
            if (this.leaving || this.closing) return;
            if (typeof controller.setSetting === 'function') controller.setSetting(name, value);
            if (name === 'orientation' && this.videoCanvas) { this.videoSize = ''; this.videoFrame(this.videoCanvas); }
            this.render();
        }
        // A tap on the self view hides it for the rest of this call; the next call shows it again.
        hideSelf() {
            if (typeof controller.setSelfView === 'function') controller.setSelfView(false);
            this.disposeSelf(); this.render();
        }
        // Automatic, then landscape, then portrait.
        cycleOrientation() { this.choose('orientation', settings.nextOrientation(this.setting('orientation'))); }
        videoFrame(canvas) {
            if (!this.view || !global.PIXI || !this.call || this.call.state !== 'callStateReady' || this.canceling || this.leaving || this.closing) return;
            var PIXI = global.PIXI;
            // Each call's media draws to its own canvas; a texture of an earlier one would freeze.
            if (this.videoCanvas !== canvas) this.disposeVideo();
            var created = !this.videoSprite;
            if (created) {
                this.videoCanvas = canvas;
                this.videoTexture = PIXI.Texture.fromCanvas(canvas);
                this.videoSprite = new PIXI.Sprite(PIXI.Texture.EMPTY);
                if (this.decor) this.decor.video.addChild(this.videoSprite); else this.view.stage.addChildAt(this.videoSprite, 0);
            }
            var base = this.videoTexture.baseTexture;
            base.update();
            // Crop (never stretch) to the layout's box. A texture with its own
            // frame keeps it across updates; PIXI 4.6 resets a full one's frame.
            var orientation = this.setting('orientation'), size = base.width + 'x' + base.height + ':' + orientation, previous = this.videoMode;
            if (size !== this.videoSize) {
                var fit = layout.video(base.width, base.height, orientation), crop = fit.crop, old = this.videoCrop;
                this.videoCrop = new PIXI.Texture(base, new PIXI.Rectangle(crop.x, crop.y, crop.width, crop.height));
                this.videoSprite.texture = this.videoCrop;
                if (old) old.destroy(false);
                this.videoSprite.position.set(fit.rect.x, fit.rect.y);
                this.videoSprite.width = fit.rect.width; this.videoSprite.height = fit.rect.height;
                this.videoSize = size; this.videoMode = fit.mode;
            }
            this.videoSprite.visible = true;
            // The call layout follows the picture's shape, or the person's fixed choice.
            if (created || previous !== this.videoMode) this.render();
        }
        // The own-camera picture (media.js `self`): a canvas while the camera sends, null when it stops.
        selfFrame(canvas) {
            var PIXI = global.PIXI;
            if (!canvas || !this.view || !PIXI || !this.decor || !this.call || this.call.state !== 'callStateReady' || this.leaving || this.closing) {
                if (!canvas || !this.call) this.disposeSelf();
                return;
            }
            if (this.selfCanvas !== canvas) this.disposeSelf();
            var created = !this.selfSprite;
            if (created) {
                this.selfCanvas = canvas; this.selfTexture = PIXI.Texture.fromCanvas(canvas);
                this.selfSprite = new PIXI.Sprite(this.selfTexture);
                this.decor.video.addChild(this.selfSprite);
            }
            this.selfTexture.baseTexture.update();
            if (created) this.render();
        }
        disposeSelf() {
            if (this.selfSprite) { this.selfSprite.destroy(); this.selfTexture.destroy(true); }
            this.selfSprite = null; this.selfTexture = null; this.selfCanvas = null;
        }
        disposeVideo() {
            if (this.videoSprite) { this.videoSprite.destroy(); if (this.videoCrop) this.videoCrop.destroy(false); this.videoTexture.destroy(true); }
            this.videoSprite = null; this.videoTexture = null; this.videoCrop = null; this.videoCanvas = null; this.videoMode = null; this.videoSize = '';
            this.disposeSelf();
        }
        screenName() {
            if (this.leaving || this.closing || this.state === 'closing') return 'waiting';
            if (this.pendingCall) return 'incoming';
            if (this.confirm && !this.call) return 'incoming';
            if (this.failedCall && !this.call && this.state === 'ready') return 'incoming';
            if ((this.search || this.spoken) && !this.call && this.state === 'ready') return 'waiting';
            if (this.call) return this.call.state !== 'callStateReady' ? 'incoming' : (this.videoMode || this.setting('orientation')) === 'landscape' ? 'landscape' : 'portrait';
            return {ready: 'contacts', settings: 'settings', qr: 'signin', password: 'password'}[this.state] || 'waiting';
        }
        // Only changed text: each assignment refits the label's font, which is costly.
        // Never empty: the SDK label drops its texture for '' and the face renderer then fails.
        text(id, value) {
            value = value || ' ';
            if (this.labels[id] === value) return;
            var component = this.component(id);
            if (component) { component.text = this.fit(component, value); this.labels[id] = value; }
        }
        fill(id, value) {
            var component = this.component(id);
            if (!component || this.fills[id] === value) return;
            this.fills[id] = value;
            if (component.style) component.style.fill = value;
            if (component.textDisplay && component.textDisplay.style) component.textDisplay.style.fill = value;
        }
        measure(component, value) {
            var PIXI = global.PIXI;
            if (!PIXI || !PIXI.TextMetrics || !component.style) return null;
            var style = typeof component.style.clone === 'function' ? component.style.clone() : Object.assign({}, component.style);
            if (component._originalFontSize) style.fontSize = component._originalFontSize;
            return PIXI.TextMetrics.measureText(value, style);
        }
        // The SDK shrinks text that overflows its bounds, and diverges (a frozen
        // face) when it cannot fit. Shorten with an ellipsis so it always fits.
        fit(component, value) {
            var bounds = component.bounds, self = this;
            if (!bounds || !bounds.width || !this.measure(component, value)) return value;
            return layout.fit(value, bounds.width, function (candidate) {
                var size = self.measure(component, candidate);
                return !bounds.height || size.height <= bounds.height ? size.width : Infinity;
            });
        }
        render() {
            if (!this.view || typeof this.view.getComponentById !== 'function' || this.view.state === 'destroyed') return;
            var self = this, screen = this.screen = this.screenName(), decorated = this.ensureDecor();
            // The SDK darkens the screen's edges over every view (its border); over the caller's
            // video that reads as a smudge, so the call screens turn it off.
            if (jibo.face && jibo.face.views && 'borderVisible' in jibo.face.views) jibo.face.views.borderVisible = screen !== 'portrait' && screen !== 'landscape';
            Object.keys(this.groups).forEach(function (group) {
                self.groups[group].forEach(function (id) { self.show(id, group === 'base' || group === screen); });
            });
            if (screen !== 'contacts' && (this.dragging || this.animation)) { this.dragging = null; this.animation = null; this.slide = {x: 0, velocity: 0, target: 0}; }
            this.panning(screen === 'contacts');
            this.idle.watch(screen === 'contacts');
            // On the contacts screen the line under the pager tells of a call that rang unseen.
            // On the settings screen it says what the background choice does, unless there is news.
            var note = screen === 'contacts' ? (this.missed ? T.missedFrom + (this.missed.name || '').trim() : this.notice) :
                screen === 'settings' ? this.message || (this.setting('background') ? T.backgroundHintOn : T.backgroundHintOff) : this.message;
            this.text('message', note);
            this.show('message', !!note);
            var message = this.component('message');
            if (message && message.display) message.display.y = layout.message.y[screen] || layout.message.y.other;
            var closing = this.leaving || this.closing || this.state === 'closing';
            this.text('waiting', closing ? T.closing : this.search ? T.lookingFor + this.search.name + '…' : this.state === 'closed' ? T.signedOut : this.state === 'stopped' ? T.stopped :
                this.state === 'setup' ? T.setupMissing : T.title);
            var loading = screen === 'waiting' && (closing || ['closed', 'stopped', 'setup'].indexOf(this.state) < 0);
            this.show('loading', loading);
            var loader = this.component('loading'), clip = loader && loader.movieClip && loader.movieClip.content;
            if (clip) { if (loading) clip.play(); else clip.stop(); }
            this.renderContacts(screen);
            this.text('password', this.password ? '•'.repeat(Math.min(Array.from(this.password).length, 24)) : T.passwordHint);
            this.fill('password', this.password ? C.text : C.caption);
            for (var k = 0; k < 40; ++k) this.text('key' + k + '-text', this.characters()[k] === ' ' ? '␣' : this.characters()[k]);
            this.renderCall(screen);
            if (screen === 'settings') this.renderSettings();
            if (decorated) this.renderDecor(screen);
            this.ticking(!!this.call && !!this.callStarted);
            var dialing = this.pendingCall || this.call && this.call.outgoing &&
                ['callStatePending', 'callStateExchangingKeys'].indexOf(this.call.state) >= 0;
            if (dialing && !this.canceling && !closing) this.callTone.start(); else this.callTone.stop();
            var ringing = this.call && !this.call.outgoing && this.call.state === 'callStatePending' && !this.preparing;
            if (ringing && !this.canceling && !closing) this.ringTone.start(); else this.ringTone.stop();
            this.hear(closing || this.canceling ? null : ringing ? 'ring' : screen === 'incoming' && this.confirm && !this.call && !this.pendingCall ? 'confirm' : null);
        }
        renderContacts(screen) {
            var page = this.page, c = layout.contacts;
            for (var i = 0; i < c.perPage; ++i) {
                var contact = page.users[i], id = 'contact' + i;
                if (screen === 'contacts' && !contact) [id, id + '-text'].forEach(function (item) { this.show(item, false); }, this);
                if (!contact) continue;
                this.text(id + '-text', contact.name.trim());
                var slot = this.decor && this.decor.slots[i];
                if (slot) this.paintFace(slot.face, contact.id, contact.name, c.avatar.initials);
            }
        }
        renderCall(screen) {
            var asking = !this.call && !this.pendingCall && this.confirm;
            var failure = screen === 'incoming' && !this.call && !this.pendingCall && !asking && this.failedCall;
            this.show('failureBack', !!failure); this.show('failureBack-text', !!failure);
            this.show('failureRetry', !!failure); this.show('failureRetry-text', !!failure);
            if (failure) {
                this.text('callerName', failure.contact.name.trim());
                this.text('callerSub', failure.message);
                ['decline', 'accept', 'cancel'].forEach(function (id) { this.show(id, false); this.show(id + '-text', false); }, this);
                return;
            }
            var call = this.call || this.pendingCall || asking && {name: asking.name, user_id: asking.id, question: true}, self = this;
            if (!call) return;
            var name = (call.name || '').trim(), ready = call.state === 'callStateReady';
            this.text('callerName', name);
            this.text('callerSub', call.question ? T.callQuestion : call.outgoing ? T.outgoing : T.incoming);
            this.text('accept-text', call.question ? T.call : T.accept); this.text('decline-text', call.question ? T.cancel : T.decline);
            if (screen === 'incoming') {
                this.show('callerSub', !this.message);
                ['accept', 'decline'].forEach(function (id) {
                    var visible = !call.outgoing && !self.canceling && (id === 'decline' || !self.preparing);
                    self.show(id, visible); self.show(id + '-text', visible);
                });
                this.show('cancel', !!call.outgoing); this.show('cancel-text', !!call.outgoing);
            }
            this.text('pName', name); this.text('pKind', T.videoCall + ' · ' + this.elapsed());
            this.text('pHint', this.mediaState === 'established' ? T.cameraOff : T.connecting);
            if (screen === 'portrait') this.show('pHint', !this.videoSprite);
            this.text('lChip', this.chipText());
            this.text('mute-text', microphoneEnabled ? (this.muted ? T.unmute : T.mute) : T.micOff);
            var engaged = {mute: this.muted, camera: this.camera, tracking: this.tracking}, orientation = this.setting('orientation');
            this.text('orientation-text', T.orientation[orientation]);
            ['', 'l'].forEach(function (prefix) {
                var mine = (prefix ? 'landscape' : 'portrait') === screen;
                if (!mine) return;
                layout.callButtons.forEach(function (name) {
                    var on = !!engaged[name], usable = ready || name === 'hangup';
                    if (name === 'orientation') settings.ORIENTATIONS.forEach(function (mode) { self.show(prefix + name + capital(mode), usable && mode === orientation); });
                    else {
                        self.show(prefix + name, usable && !on);
                        if (CALL[name][3]) self.show(prefix + name + 'On', usable && on);
                    }
                    if (!prefix) self.show(name + '-text', usable);
                });
            });
        }
        renderSettings() {
            var self = this, background = !!this.setting('background'), orientation = this.setting('orientation');
            this.show('background', !background); this.show('backgroundOn', background);
            this.text('background-text', background ? T.backgroundOn : T.backgroundOff);
            settings.ORIENTATIONS.forEach(function (mode) { self.show('videoMode' + capital(mode), mode === orientation); });
            this.text('videoMode-text', T.orientationLabel + T.orientation[orientation].toLowerCase());
        }
        renderDecor(screen) {
            var d = this.decor, page = this.page;
            Object.keys(d.screens).forEach(function (name) { d.screens[name].visible = name === screen; });
            d.panel.visible = screen === 'portrait';
            d.video.visible = screen === 'portrait' || screen === 'landscape';
            if (this.selfSprite && d.video.visible) {
                var at = layout.selfView[screen];
                this.selfSprite.position.set(at.x, at.y); this.selfSprite.width = at.width; this.selfSprite.height = at.height;
                // Above the caller's picture, whichever was created first.
                d.video.addChild(this.selfSprite);
            }
            if (screen === 'contacts') {
                var around = layout.neighbours(page.offset, page.total), bar = layout.pager(page.offset, page.total);
                d.ghosts.forEach(function (ghost) { ghost.sprite.visible = ghost.index < (ghost.side < 0 ? around.previous : around.next); });
                d.track.visible = d.thumb.visible = !!bar;
                if (bar) { d.thumb.texture = this.art.pill(bar.thumb.width, bar.thumb.height, C.thumb); d.thumb.position.set(bar.thumb.x, bar.thumb.y); }
                this.place(this.slide.x);
            }
            if (screen === 'signin') this.stackSteps();
            // The sign-in link is painted only while it is shown, and wiped after.
            if (screen === 'signin' && this.qr) {
                if (d.qr.key !== this.qr) { var code = qrFactory(0, 'M'); code.addData(this.qr); code.make(); this.art.paintQr(d.qr, this.qr, code); }
            } else if (d.qr.key) this.art.wipe(d.qr);
            var contact = this.confirm || this.failedCall && this.failedCall.contact;
            var caller = this.call || this.pendingCall || contact && {user_id: contact.id, name: contact.name};
            if (caller) {
                this.paintFace(d.caller, caller.user_id, caller.name || '', layout.incoming.avatar.initials);
                d.callerPortrait.visible = !this.videoSprite;
                this.paintChips();
            }
        }
        // Sign-in steps wrap differently per font, so each starts below the previous one.
        stackSteps() {
            var s = layout.qr.steps, top = s.top, self = this;
            this.decor.badges.forEach(function (badge, index) {
                var step = self.component('step' + index), size = step && self.measure(step, step.text || '');
                if (step && step.display) step.display.y = top;
                badge.y = top;
                top += Math.min(2, Math.max(1, size ? Math.round(size.height / s.line) : 1)) * s.line + s.gap;
            });
        }
        // Landscape chips follow their text width.
        paintChips() {
            var d = this.decor, a = layout.landscape;
            var chip = this.component('lChip'), size = chip && this.measure(chip, chip.text || '');
            if (size) this.art.paintChip(d.chip, size.width + 2 * a.chip.padding, false);
        }
        elapsed() { return this.callStarted ? layout.duration(Date.now() - this.callStarted) : T.connecting; }
        chipText() { var name = this.call && (this.call.name || '').trim() || ''; return this.callStarted ? name + ' · ' + this.elapsed() : name; }
        // The call timer: only its two labels and chip change each second.
        ticking(on) {
            var self = this;
            if (on && !this.clock) this.clock = setInterval(function () {
                if (!self.call || !self.view) return;
                self.text('pKind', T.videoCall + ' · ' + self.elapsed()); self.text('lChip', self.chipText());
                if (self.decor) self.paintChips();
            }, 1000);
            if (!on && this.clock) { clearInterval(this.clock); this.clock = null; }
        }
        // Horizontal pan, registered like the SDK List: one stage gesture while contacts show.
        // Re-adding is idempotent and restores it if another List removed the shared recognizer.
        panning(on) {
            var views = jibo.face.views, touch = views._touchManager, gesture = views.GESTURE;
            if (!touch || !gesture || typeof touch.addGesture !== 'function') return;
            if (on) { this.pan = this.pan || this.onPan.bind(this); touch.addGesture(gesture.PAN, this.pan); }
            else if (this.pan) { touch.removeGesture(gesture.PAN); this.pan = null; this.dragging = null; }
        }
        onPan(event) {
            this.idle.poke();
            if (this.screen !== 'contacts' || !this.active() || this.turning) { if (this.dragging) { this.dragging = null; this.settle(0); } return; }
            if (!this.dragging) {
                if (event.isFinal) return;
                this.animation = null; this.dragging = {base: this.slide.x, total: 0};
            }
            // Hammer reports the total; the SDK's spoofed pans only per-event movement.
            if (typeof event.deltaX === 'number' && isFinite(event.deltaX)) this.dragging.total = event.deltaX;
            else if (event.srcEvent && isFinite(event.srcEvent.movementX)) this.dragging.total += event.srcEvent.movementX;
            var around = layout.neighbours(this.page.offset, this.page.total);
            if (event.isFinal) {
                var turn = layout.release(this.dragging.total, around);
                this.dragging = null;
                if (turn) this.turn(turn); else this.settle(0);
                return;
            }
            this.place(this.dragging.base + layout.drag(this.dragging.total, around));
        }
        turn(direction) {
            var self = this, offset = this.page.offset + direction * layout.contacts.perPage;
            // The helper serves one page at a time; slide back if it never answers.
            this.turning = {offset: offset, timer: setTimeout(function () { if (self.turning) self.settle(0); }, 8000)};
            controller.send({method: 'contacts', offset: offset});
            this.settle(-direction * layout.contacts.pageWidth);
        }
        // A new page becomes the centre: shift the strip by a page and spring home.
        turned(value) {
            var moved = value.offset - this.page.offset;
            this.page = value;
            if (this.turning) { clearTimeout(this.turning.timer); this.turning = null; }
            if (!moved) return;
            if (this.screen !== 'contacts') { this.slide = {x: 0, velocity: 0, target: 0}; return; }
            var shift = (moved > 0 ? 1 : -1) * layout.contacts.pageWidth;
            this.slide.x += shift;
            if (this.dragging) this.dragging.base += shift; else this.settle(0);
        }
        settle(target) {
            var self = this;
            if (this.turning && target === 0) { clearTimeout(this.turning.timer); this.turning = null; }
            this.slide.target = target;
            if (this.animation) return;
            var token = this.animation = {}, last = Date.now();
            function tick() {
                if (self.animation !== token) return;
                var now = Date.now(), steps = Math.min(4, Math.max(1, Math.round((now - last) / layout.contacts.spring.step))), state = self.slide;
                last = now;
                for (var i = 0; i < steps && !state.settled; ++i) state = layout.spring(state, self.slide.target);
                self.slide = {x: state.x, velocity: state.velocity, target: self.slide.target};
                self.place(state.x);
                if (state.settled) self.animation = null; else frame(tick);
            }
            frame(tick);
        }
        place(x) {
            this.slide.x = x;
            if (!this.view) return;
            var self = this, offset = Math.round(x);
            this.sliding.forEach(function (item) { var component = self.component(item.id); if (component && component.display) component.display.x = item.x + offset; });
            if (this.decor) this.decor.ghosts.forEach(function (ghost) { ghost.sprite.x = ghost.x + offset; });
        }
        halt() {
            this.idle.stop(); this.callTone.stop(); this.ringTone.stop(); this.hear(null); this.dropSearch(); this.confirm = null; this.pendingCall = null; this.preparation = null; this.preparing = false;
            this.dialContact = null; this.failedCall = null;
            this.panning(false); this.animation = null; this.dragging = null;
            if (this.turning) { clearTimeout(this.turning.timer); this.turning = null; }
            this.ticking(false); this.slide = {x: 0, velocity: 0, target: 0};
        }
        disposeDecor() {
            var d = this.decor;
            if (d && !d.layer._destroyed) { if (d.layer.parent) d.layer.parent.removeChild(d.layer); d.layer.destroy({children: true}); }
            if (d) d.surfaces.forEach(function (surface) { surface.texture.destroy(true); });
            if (this.art) this.art.destroy();
            this.decor = null; this.art = null; this.avatars.clear();
        }
        close(done) {
            done = done || function () {};
            if (this.closing) { this.closing.then(function () { done(); }, done); return; }
            var self = this;
            this.password = ''; this.qr = null; this.call = null; this.state = 'closing'; this.message = '';
            this.halt();
            this.disposeVideo();
            this.render();
            // Painted textures go once the view (and every sprite using them) is gone.
            // Whatever controller.close reports, the view must go, or the next open finds a view
            // that is no longer on the face and draws nothing.
            this.closing = controller.close().catch(function (error) {
                self.diagnostics.error('close: ' + (error && error.message || error));
            }).then(function () {
                var views = jibo.face.views, view = self.view;
                if (!view) return;
                if (views.currentView !== view) {
                    if (view.state !== 'destroyed') self.disposeHidden(views, view);
                    self.view = null; return;
                }
                return new Promise(function (resolve, reject) {
                    views.changeView({remove: true, leaveEmpty: views.viewStackLength === 1, transitionClose: views.TRANSITION.OUT},
                        function () { self.view = null; resolve(); }, function () { reject(Error('telejibo_view_close_failed')); });
                });
            }).then(function () { self.disposeDecor(); });
            this.closing.then(function () { self.closing = null; self.leaving = false; done(); }, function (error) { self.closing = null; self.leaving = false; done(error); });
        }
        disposeHidden(views, view) {
            // The archived View.destroy clears manager-wide input queues. Only
            // tear down our own asset-free hidden group/stage after transitions.
            var process = views._viewProcess, tween = jibo.face.tween;
            if (!process || process.active || process.processQueue && process.processQueue.length ||
                !views.ComponentGroup || !views.STATE || !tween || typeof tween.stop !== 'function' || !view.viewStateStacked)
                throw Error('telejibo_hidden_view_cleanup_unavailable');
            var visited = [], parents = [], cursor = views.currentView;
            while (cursor) {
                if (visited.indexOf(cursor) >= 0) throw Error('telejibo_view_parent_cycle');
                visited.push(cursor);
                if (cursor.pausedParent === view) parents.push(cursor);
                cursor = cursor.pausedParent;
            }
            parents.forEach(function (parent) { parent.pausedParent = view.pausedParent; });
            view.pausedParent = null;
            view.status = views.STATE.DESTROYED;
            views.ComponentGroup.prototype.destroy.call(view);
            if (view.stage) {
                tween.stop(view.stage);
                if (view.stage.parent) view.stage.parent.removeChild(view.stage);
                view.stage.destroy({children: true});
            }
            if (view.pauseOverlay) view.pauseOverlay.destroy();
            view.pauseOverlay = null; view._stage = null; view._viewManager = null; view._viewState = null;
        }
        destroy(done) { this.close(error => super.destroy(baseError => done(error || baseError))); }
    };
};
