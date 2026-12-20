# Build, test and release

Needs Python 3.10+ and Node.js 20+ (for the tests and the packager's key
encoder). The skill itself targets the robot's Node 6: ES2015, no async/await,
no `Object.entries`.

## Tests

```sh
node --test tests/*.test.mjs
```

They cover the layout rules (safe area, touch sizes, paging), the app key, the
helper launch and supervisor, media framing and the device lifecycle (with fake
devices), the skill controller, and the packager's limits and contents. The
helper's own tests are described in [helper/README.md](../helper/README.md).

## The helper

The Telegram helper (`telejibo/bin/telegram-helper` and `libtdjson.so`) is built
from this repository's `helper/` directory: its C++ source, pinned dependencies
and build tooling. The full steps, requirements and timing are in
[helper/README.md](../helper/README.md). In short, from `helper/`:

```sh
python3 tools/setup.py && python3 fetch.py && python3 build-tdlib.py
python3 fetch-media.py && python3 build-media.py
python3 relink-tdlib.py --optimize-generated
python3 stage.py            # writes helper/data/payload/
```

`stage.py` records the SHA-256 of the binaries and of the helper source tree in
`payload/stage.json`. The packager refuses a payload whose binaries differ from
that record, or one built from older helper source than the tree it packages.

`tools/release-build.sh [--jobs N] [--api-file <private>/api.json]` runs everything
on this page in order: the tests, the helper build, the helper's host tests and
the packager. The release workflow runs that same file.

## Artwork

```sh
python3 tools/make-art.py            # telejibo/resources/icons/*.png
```

The script renders the in-skill icons deterministically. The store and menu
artwork is checked in at the repository root. Keep `icon.png` at 330 × 330 with
a transparent background so BEacon can show its tile gradient. Keep `banner.png`
at 1600 × 900 and under 2 MB.

## Package

```sh
python3 tools/package.py --api-file <private>/api.json
```

The helper payload defaults to `helper/data/payload` (`--helper-payload` overrides
it). `--api-file` is the publisher's Telegram app key from
[my.telegram.org](https://core.telegram.org/api/obtaining_api_id). Keep it
outside this repository; `.gitignore` refuses `api.json`, `telejibo/bin/` and
`telejibo/config/` anyway. Without it the build installs, but each robot then
needs its own `api.override.json`.

The result is `dist/TeleJibo.zip`: store metadata at the root, the skill in
`telejibo/`, the helper in `telejibo/bin/` with its notices and source snapshot
in `telejibo/helper/`. The packager checks BEacon's limits (32 MB compressed,
64 MB expanded, 1,024 entries) and prints the numbers.

## Try it

- **Simulator** (jibo-web-sim with a BE profile and `ROBOT_ARM_ROOT`): BEacon
  **⋮ → Upload Skill ZIP**, or
  `curl -X PUT --data-binary @dist/TeleJibo.zip 'http://127.0.0.1:8123/api/skills/upload?name=TeleJibo.zip'`.
  Turn on the Camera tab for the camera.
- **Robot**: the same upload through the robot's BEacon.

## Release (BEacon Store)

The release ZIP is not built on a developer's machine. The workflow
`.github/workflows/release.yml` builds it on a clean GitHub runner from the tag
alone, with `tools/release-build.sh`, runs the helper's ARM programs under qemu,
and signs a build attestation for the ZIP and the two helper binaries.

1. Bump `version` in both `manifest.json` and `telejibo/package.json`, and
   `supported` if TeleJibo needs a newer BEam.
2. Push the commit, then tag it `v<version>` and push the tag. The workflow
   refuses a tag that differs from the version in `manifest.json`.
3. When the run is done there is a draft release with `TeleJibo-<version>.zip` attached and
   its SHA-256 in the text. Install that ZIP on a robot and test it.
4. Publish the draft (not as a prerelease). The Store prefers the attached ZIP;
   the tag's source ZIP has no helper, so it cannot work.
5. The Store reads `manifest.json`, `README.md` and `banner.png` from the tag.
   Listing in the official storefront is up to its maintainers.

The workflow takes the publisher's Telegram app key from the repository secret
`TELEGRAM_API_JSON` (the contents of `api.json`); a tag run without it fails.
**Actions → Release build → Run workflow** builds any branch the same way and
keeps the ZIP as a run artifact, without a release.

Anyone can check that a downloaded ZIP came from that workflow and which commit
it was built from:

```sh
gh attestation verify TeleJibo-<version>.zip --repo CasperH2O/TeleJibo
```
