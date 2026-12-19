// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// Voice for TeleJibo: who the person asked to call ("Hey Jibo, video call Anna"), which
// contact that is, and short spoken answers while a question is on screen ("yes", "no",
// "answer", "decline"; only a short answer counts, see ringDecision and confirmDecision).
// Listening uses Jibo's own speech turn (jibo.jetstream), only while such a question shows,
// and never while a call's microphone is open. What is heard is used at once and not kept.
// Runs on the robot's Node 6: ES2015 only.

function words(text) {
    return String(text || '').toLowerCase().replace(/[^a-z0-9À-￿' ]+/g, ' ').replace(/\s+/g, ' ').trim();
}
// The name after "call" in what launched the skill, or ''.
function callee(text) {
    var said = words(text).replace(/^(hey |hello |hi )?jibo /, '');
    var found = /(?:^| )call(?: to| with)? (.+)$/.exec(said);
    if (!found) return '';
    var name = found[1].replace(/ (please|now|for me)$/, '').replace(/ (on|with|using|in|through|via) (telegram|telejibo|tele jibo|telly jibo)$/, '')
        .replace(/^(my |the )/, '').trim();
    if (!name || ['someone', 'somebody', 'a friend', 'me', 'on telegram', 'with telejibo', 'on telejibo', 'telejibo', 'telegram'].indexOf(name) >= 0) return '';
    return name.slice(0, 60);
}
// Accents off ("zoë" → "zoe"), where this Node can decompose them.
function plain(text) {
    try { return text.normalize('NFD').replace(/[̀-ͯ]/g, ''); } catch (_) { return text; }
}
// A rough sound of a name, so spellings that sound alike compare equal: "Casper" and
// "Kasper", "John" and "Jon", "Michael" and "Mikael", "Philip" and "Filip", "Sara" and "Sarah".
function sound(text) {
    return plain(text).replace(/'/g, '').replace(/ph/g, 'f').replace(/th/g, 't').replace(/ck/g, 'k')
        .replace(/c(?=[eiy])/g, 's').replace(/[cq]/g, 'k').replace(/x/g, 'ks').replace(/z/g, 's').replace(/y/g, 'i')
        .replace(/([^aeiou ])h/g, '$1').replace(/h(?![aeiou])/g, '').replace(/(.)\1+/g, '$1');
}
// Letters to add, drop, change or swap with the next one to turn one text into the other
// (optimal string alignment distance).
function distance(a, b) {
    var rows = [], i, j;
    for (i = 0; i <= a.length; i++) { rows.push([i]); for (j = 1; j <= b.length; j++) rows[i].push(i ? 0 : j); }
    for (i = 1; i <= a.length; i++) for (j = 1; j <= b.length; j++) {
        var cost = a[i - 1] === b[j - 1] ? 0 : 1;
        rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + cost);
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
    }
    return rows[a.length][b.length];
}
// How close what was said sounds to a name or one of its words, for names that are not
// heard exactly: 0.9 sounds the same, 0.6 one letter off, 0.3 two letters off (long names
// only), 0 too far. Short names must sound the same: "Bob" and "Rob" are different people.
function near(said, name) {
    var a = sound(said);
    if (a.replace(/ /g, '').length < 3) return 0;
    var allowed = a.length >= 7 ? 2 : a.length >= 4 ? 1 : 0, best = allowed + 1;
    [name].concat(name.indexOf(' ') > 0 ? name.split(' ') : []).forEach(function (part) {
        best = Math.min(best, distance(a, sound(part)));
    });
    return best > allowed ? 0 : [0.9, 0.6, 0.3][best];
}
// How well a contact's name fits what was said: 3 the whole name, 2 one of its words
// (a first name), 1 a word that starts with it, below 1 a name that sounds close (near),
// 0 no fit.
function fit(said, name) {
    var a = words(said), b = words(name);
    if (!a || !b) return 0;
    if (a === b || plain(a) === plain(b)) return 3;
    var parts = b.split(' ');
    if (parts.indexOf(a) >= 0 || b.indexOf(a + ' ') === 0) return 2;
    if (parts.some(function (part) { return part.indexOf(a) === 0 && a.length >= 3; })) return 1;
    return near(a, b);
}
// The best callable contact for the spoken name, or null. `certain` is false when another
// contact fits equally well. A close-sounding name is still only a guess: the confirm
// screen asks before anything is dialled.
function match(said, contacts) {
    var best = null, score = 0, tied = false;
    (contacts || []).forEach(function (contact) {
        if (!contact || !contact.available) return;
        var value = fit(said, contact.name);
        if (value > score) { best = contact; score = value; tied = false; }
        else if (value && value === score && best && best.id !== contact.id) tied = true;
    });
    return best ? {contact: best, score: score, certain: !tied} : null;
}
var NO = ['no', 'nope', 'nah', 'cancel', 'stop', 'never mind', 'nevermind', 'decline', 'reject', 'ignore', 'hang up', 'not now', "don't", 'do not'];
// A ringing call listens without "Hey Jibo", so a TV or a chat in the room must not be able to
// answer it or hang up on the caller: the whole utterance, minus filler words, has to be one
// of these commands. "okay" or "the answer is 42" do nothing.
var RING_YES = ['answer', 'accept', 'pick up'];
var RING_NO = ['decline', 'reject', 'ignore', 'hang up', 'no', 'not now'];
var RING_FILLER = ['please', 'hey', 'jibo', 'it', 'the', 'this', 'that', 'call'];
function without(said, filler) {
    return said.split(' ').filter(function (word) { return filler.indexOf(word) < 0; }).join(' ');
}
function ringDecision(text) {
    var rest = without(words(text), RING_FILLER);
    if (RING_YES.indexOf(rest) >= 0) return 'yes';
    if (RING_NO.indexOf(rest) >= 0) return 'no';
    return null;
}
// The "Video call?" question listens without "Hey Jibo" too, and a yes dials: the whole
// utterance, minus filler words and the contact's name, has to be a short yes ("yes",
// "yeah, call", "do it", "yes, call Anna"). The name counts as it is heard, the way the search
// found the contact ("Jon" for John). "okay", "sure" and "I will call you later" do nothing.
// A refusal anywhere in what was said drops the question: that dials nobody.
var CONFIRM_YES = /^(?:(?:yes|yeah|yep|yup)(?: (?:call|do it|go ahead))?|call|do it|go ahead)$/;
var CONFIRM_FILLER = ['please', 'hey', 'jibo', 'them', 'him', 'her', 'now', 'video'];
function confirmDecision(text, name) {
    var said = words(text), spaced = ' ' + said + ' ';
    if (NO.some(function (phrase) { return spaced.indexOf(' ' + phrase + ' ') >= 0; })) return 'no';
    var rest = without(said, CONFIRM_FILLER).split(' ').filter(function (word) { return !fit(word, name); }).join(' ');
    return CONFIRM_YES.test(rest) ? 'yes' : null;
}
// 'yes', 'no' or null for what was said while a question shows. `mode`: 'ring' for a ringing
// call, 'confirm' for the question before dialling `name`.
function decision(text, mode, name) {
    return mode === 'ring' ? ringDecision(text) : confirmDecision(text, name);
}

// Repeated short listening turns until stop() or `heard(text)` returns true.
class Listener {
    constructor(jibo, log) { this.jibo = jibo; this.log = log; this.token = null; this.turn = null; }
    available() {
        var jetstream = this.jibo && this.jibo.jetstream;
        return !!(jetstream && typeof jetstream.startLocalTurn === 'function') && !(this.jibo.privacyController && this.jibo.privacyController.enabled);
    }
    active() { return !!this.token; }
    // options: {seconds per turn (8), turns (at most; 6)}
    start(heard, options) {
        this.stop();
        if (!this.available()) return false;
        var self = this, jibo = this.jibo, token = this.token = {}, left = options && options.turns || 6, seconds = options && options.seconds || 8;
        function again() {
            if (self.token !== token) return;
            if (left-- <= 0 || !self.available()) { self.token = null; return; }
            // No listening animation over our own screen.
            try { if (jibo.embodied && jibo.embodied.listen && jibo.embodied.listen.disableOnce) jibo.embodied.listen.disableOnce(); } catch (_) {}
            // The cloud returns this rule's transcript as it was heard, with no command matching.
            Promise.resolve().then(function () {
                return jibo.jetstream.startLocalTurn({nluRules: ['agent/conversation'], sosTimeout: seconds, ignoreGlobalRules: true, ignoreHJ: true});
            }).then(function (turn) {
                if (self.token !== token) { try { turn.cancel(); } catch (_) {} return null; }
                self.turn = turn;
                return turn.promise.then(function (result) {
                    if (self.turn === turn) self.turn = null;
                    if (self.token !== token) return;
                    var types = jibo.jetstream.types && jibo.jetstream.types.TurnResultType || {};
                    if (result && (result.status === types.INTERRUPTED || result.status === types.CANCELED) && result.status !== undefined) { self.token = null; return; }
                    var inner = result && result.result, text = inner && (inner.text || inner.asr && inner.asr.text) || '';
                    if (text && heard(String(text)) === true) { self.token = null; return; }
                    again();
                });
            }).catch(function (error) {
                if (self.token !== token) return;
                self.token = null;
                if (self.log) self.log.info('voice: listening is not available (' + (error && (error.message || error)) + ')');
            });
        }
        again();
        return true;
    }
    stop() {
        var turn = this.turn; this.token = null; this.turn = null;
        if (turn) try { turn.cancel(); } catch (_) {}
    }
}

module.exports = {words: words, callee: callee, fit: fit, match: match, decision: decision, Listener: Listener};
