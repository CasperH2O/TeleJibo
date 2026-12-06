// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// Private data outside the installed package, so it survives skill updates, BEam OTAs and
// restarts. It lives in the skill's own section of the Knowledge base, which BEam 3.2.0 lets a
// skill read and write without any permission (D45). BEacon's Settings would write its own
// settings.json here, so TeleJibo declares no manifest settings (D45).
var fs = require('fs'), path = require('path');

var NAME = 'telejibo';
function dataRoot() {
    if (process.env.TELEJIBO_DATA_DIR) return path.resolve(process.env.TELEJIBO_DATA_DIR);
    return '/opt/jibo/Knowledge/' + NAME;
}
// mkdir -p with private (0700) directories; an existing non-directory is an error.
function ensureDirectory(dir) {
    try { fs.mkdirSync(dir, 448); }
    catch (error) {
        if (error.code === 'ENOENT') { ensureDirectory(path.dirname(dir)); fs.mkdirSync(dir, 448); }
        else if (error.code !== 'EEXIST' || !fs.statSync(dir).isDirectory()) throw error;
    }
    return dir;
}
module.exports = {NAME: NAME, dataRoot: dataRoot, ensureDirectory: ensureDirectory};
