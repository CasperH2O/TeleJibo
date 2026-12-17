// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// Closes the skill after a quiet minute on the contacts screen: someone who opened it by
// accident or walked away gets Jibo back. The screen reports where it is (watch) and every
// touch (poke); nothing here knows about views or calls.
// Timers are called as plain functions: a stored setTimeout throws "Illegal invocation" in the page.
function createIdle(options) {
    var timer = null, running = false;
    function clear() { if (timer !== null) { clearTimeout(timer); timer = null; } }
    function arm() {
        clear();
        timer = setTimeout(function () { timer = null; running = false; options.onIdle(); }, options.ms);
    }
    return {
        // Run while the watched screen is showing; a repeat call while it runs keeps the clock.
        watch: function (on) {
            if (!on) { running = false; clear(); return; }
            if (!running) { running = true; arm(); }
        },
        // A tap or swipe: the minute starts again.
        poke: function () { if (running) arm(); },
        stop: function () { running = false; clear(); }
    };
}
module.exports = createIdle;
