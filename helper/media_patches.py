"""Edits to the pinned sources, as exact text replacements.

build-media.py applies them to the extracted copies; verify-media-sources.py expects them when it
compares the copies with the archives. The same edits are written out as diffs in media/patches/.
"""
PATCHES = [
    {'name': 'ffmpeg/configure: require sysctl header and symbol', 'source': 'ffmpeg', 'file': 'configure',
     'before': 'check_func  sysctl\n', 'after': 'check_func_headers sys/sysctl.h sysctl\n'},
    # tg_owt asks libopus for "no DRED" with a check that aborts the process when libopus answers
    # "unimplemented". Our libopus has no DRED (its neural weights are not part of the pinned
    # source), and no DRED is what the answer would have set.
    {'name': 'tg_owt opus_interface.cc: no DRED is not an error', 'source': 'tg_owt',
     'file': 'src/modules/audio_coding/codecs/opus/opus_interface.cc',
     'before': ('  if (inst) {\n    return ENCODER_CTL(inst, OPUS_SET_DRED_DURATION(duration_10ms));\n'),
     'after': ('  if (inst) {\n    const int result = ENCODER_CTL(inst, OPUS_SET_DRED_DURATION(duration_10ms));\n'
               '    return result == OPUS_UNIMPLEMENTED && duration_10ms == 0 ? 0 : result;\n')},
]


def apply(sources):
    """Apply every edit under the directory holding the extracted sources; fail if the context moved."""
    for patch in PATCHES:
        path = sources / patch['source'] / patch['file']
        text = path.read_text()
        if patch['before'] in text:
            path.write_text(text.replace(patch['before'], patch['after']))
        elif patch['after'] not in text:
            raise SystemExit('Patch context changed: ' + patch['name'])
