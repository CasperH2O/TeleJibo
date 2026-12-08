import test from 'node:test';
import assert from 'node:assert/strict';
import CallLog from '../telejibo/lib/call-log.js';

function fixture() {
    const lines = [];
    const write = (...parts) => lines.push(parts.join(' '));
    return {calls: new CallLog(), log: {info: write, error: write}, lines};
}

test('one local number joins the request, distinct pending states and discard reason without contact details', () => {
    const {calls, log, lines} = fixture();
    const pending = {call_id: 73127, user_id: 34896, name: 'Private name', outgoing: true, state: 'callStatePending'};
    calls.request(log);
    calls.call(log, {...pending, is_created: false, is_received: false});
    calls.call(log, {...pending, is_created: true, is_received: false});
    calls.call(log, {...pending, is_created: true, is_received: false, name: 'Another name'});
    calls.call(log, {...pending, is_created: true, is_received: true});
    calls.call(log, {...pending, state: 'callStateDiscarded', discard_reason: 'declined_or_busy'});
    assert.equal(lines.length, 5);
    assert.ok(lines.every(line => line.includes('call #1 outgoing')));
    assert.match(lines[2], /created=true received=false/);
    assert.match(lines[4], /created=true received=true reason=declined_or_busy elapsed_ms=\d+/);
    assert.doesNotMatch(lines.join('\n'), /name|73127|34896/);
    assert.equal(calls.attempt, null);
});

test('rejected creation records its operation and code and frees the number for the next attempt', () => {
    const {calls, log, lines} = fixture();
    calls.request(log);
    calls.error(log, {operation: 'create_call', reason: 'telegram_request_failed', code: 403, message: 'Keep me private'});
    assert.match(lines[1], /call #1 error operation=create_call reason=telegram_request_failed code=403/);
    assert.doesNotMatch(lines[1], /Keep me private/);
    assert.equal(calls.attempt, null);
    calls.request(log);
    calls.call(log, {call_id: 8, outgoing: true, state: 'callStateDiscarded', discard_reason: 'Private payload'});
    assert.match(lines[3], /call #2 outgoing callStateDiscarded created=unknown received=unknown reason=unknown/);
});

test('repeated signaling errors produce one line during a call and no lines after it', () => {
    const {calls, log, lines} = fixture();
    const error = {operation: 'call_signaling', reason: 'telegram_request_failed', code: 400};
    calls.call(log, {call_id: 8, outgoing: false, state: 'callStatePending'});
    for (let i = 0; i < 500; ++i) calls.error(log, error);
    calls.interrupted(log, 'helper stopped');
    calls.error(log, error);
    assert.equal(lines.length, 3);
    assert.match(lines[1], /call #1 error operation=call_signaling/);
    assert.match(lines[2], /call #1 helper stopped/);
});

test('a concurrent incoming call keeps its own number when outgoing creation fails', () => {
    const {calls, log, lines} = fixture();
    calls.request(log);
    const incoming = {call_id: 8, outgoing: false};
    calls.call(log, {...incoming, state: 'callStatePending'});
    calls.error(log, {operation: 'create_call', reason: 'call_busy'});
    calls.error(log, {operation: 'media_start', reason: 'engine_start_failed'});
    calls.media(log, 'failed');
    assert.match(lines[2], /call #1 error operation=create_call reason=call_busy/);
    assert.match(lines[3], /call #2 error operation=media_start reason=engine_start_failed/);
    assert.match(lines[4], /call #2 media=failed/);
});
