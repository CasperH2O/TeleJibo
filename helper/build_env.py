"""What the helper build scripts share to keep the build machine out of the binaries: its
folders (compiler flags), its clock and its git checkout (environment), and the size of one
build step."""
import argparse
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
# A first build on a four-core machine keeps every step well inside this.
STEP_LIMIT = '120m'
# OpenSSL writes its install folders into the library. This one exists on no robot, so
# nothing is ever read from it, and it is the same on every build machine.
OPENSSL_PREFIX = '/telejibo-helper/prefix'


def path_flag():
    """Compiler flag: sources below this directory are named helper/... in __FILE__ texts."""
    return '-ffile-prefix-map=' + str(HERE) + '=helper'


def environment():
    """Environment for every build step. The pinned build time is used for dates in the output.
    The ceiling stops git at this directory: FFmpeg and OpenH264 ask git for a version, and
    would otherwise take this repository's commit for their own."""
    pins = json.loads((HERE / 'pins.json').read_text())
    return {'SOURCE_DATE_EPOCH': str(pins['source_date_epoch']), 'GIT_CEILING_DIRECTORIES': str(HERE)}


def jobs_argument(parser):
    def count(text):
        value = int(text)
        if not 1 <= value <= 64:
            raise argparse.ArgumentTypeError('1 to 64')
        return value
    parser.add_argument('--jobs', type=count, default=8, help='Parallel compile jobs (default 8)')
