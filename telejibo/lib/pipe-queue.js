// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// Bytes still waiting in a writable stream; Node 6 streams have no `writableLength`.
function queued(stream) { return typeof stream.writableLength === 'number' ? stream.writableLength : stream._writableState && stream._writableState.length || 0; }
module.exports = {
    queued: queued,
    // 200 ms of S16LE stereo 48 kHz audio: more waiting in a pipe means whole blocks are dropped.
    AUDIO_LIMIT: 38400
};
