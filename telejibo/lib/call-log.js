// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

var STATES = ['callStatePending', 'callStateExchangingKeys', 'callStateReady', 'callStateHangingUp', 'callStateDiscarded', 'callStateError'];
var DISCARD_REASONS = ['declined_or_busy', 'missed', 'disconnected', 'hung_up', 'upgraded'];
var CALL_OPERATIONS = ['create_call', 'accept_call', 'discard_call', 'call_signaling', 'media_start'];
var OPERATIONS = CALL_OPERATIONS.concat(['qr', 'password', 'contacts']);
var ERRORS = ['telegram_request_failed', 'media_adapter_unavailable', 'engine_start_failed', 'contact_unavailable', 'call_busy',
    'no_incoming_call', 'invalid_command_or_state', 'invalid_control', 'invalid_command', 'invalid_password_input', 'invalid_page', 'heartbeat_expired'];

function known(value, choices, fallback) { return choices.indexOf(value) >= 0 ? value : fallback; }
function code(value) { return Number.isInteger(value) && value !== 0 && Math.abs(value) <= 2147483648 ? ' code=' + value : ''; }
function flag(value) { return typeof value === 'boolean' ? String(value) : 'unknown'; }
function elapsed(attempt) { return 'elapsed_ms=' + Math.max(0, Date.now() - attempt.at); }

module.exports = class CallLog {
    constructor() { this.serial = 0; this.pending = null; this.attempt = null; }
    next(outgoing) {
        this.serial = this.serial % 999999 + 1;
        return {number: this.serial, outgoing: outgoing, at: Date.now(), id: null, status: null, errors: []};
    }
    request(log) {
        this.pending = this.next(true);
        log.info('call #' + this.pending.number, 'outgoing requested');
    }
    call(log, event) {
        var state = known(event.state, STATES, null);
        if (!state) return;
        var current = this.attempt;
        if (!current || current.id !== event.call_id) {
            current = this.attempt = event.outgoing && this.pending || this.next(!!event.outgoing);
            if (event.outgoing) this.pending = null;
            current.id = event.call_id;
        }
        if (typeof event.is_created === 'boolean') current.created = event.is_created;
        if (typeof event.is_received === 'boolean') current.received = event.is_received;
        var status = state;
        if (state === 'callStatePending' || state === 'callStateDiscarded' || state === 'callStateError') {
            status += ' created=' + flag(current.created) + ' received=' + flag(current.received);
        }
        if (state === 'callStateDiscarded') status += ' reason=' + known(event.discard_reason, DISCARD_REASONS, 'unknown');
        if (state === 'callStateError') status += code(event.code);
        if (current.status !== status) {
            log.info('call #' + current.number, current.outgoing ? 'outgoing' : 'incoming', status, elapsed(current));
            current.status = status;
        }
        if (state === 'callStateDiscarded' || state === 'callStateError') this.attempt = null;
    }
    media(log, state) {
        var current = this.attempt;
        if (!current || ['established', 'failed'].indexOf(state) < 0 || current.media === state) return;
        current.media = state;
        log.info('call #' + current.number, 'media=' + state, elapsed(current));
    }
    error(log, event) {
        var operation = known(event.operation, OPERATIONS, 'internal');
        var reason = known(event.reason, ERRORS, 'unknown');
        var current = operation === 'create_call' ? this.pending : this.attempt;
        if (operation === 'create_call') this.pending = null;
        if (operation === 'call_signaling' && !current) return;
        var label = 'helper error', timing = '';
        if (current && CALL_OPERATIONS.indexOf(operation) >= 0) {
            if (current.errors.indexOf(operation) >= 0) return;
            current.errors.push(operation);
            label = 'call #' + current.number + ' error';
            timing = elapsed(current);
        }
        log.error(label, 'operation=' + operation, 'reason=' + reason + code(event.code), timing);
    }
    interrupted(log, reason) {
        [this.attempt, this.pending].forEach(function (attempt) {
            if (attempt) log.info('call #' + attempt.number, reason, elapsed(attempt));
        });
        this.attempt = null; this.pending = null;
    }
};
