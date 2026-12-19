# Helper setup

The helper uses private stdin/stdout JSON-line pipes for account and call control.
The skill starts and supervises it automatically. For helper development on
compatible ARM Linux, place the built helper and TDLib library together and run:

```sh
./telegram-helper --api-file /path/to/private/api.json --state-dir /path/to/private/account
```

Create `api.json` with your own integer `api_id` and string `api_hash` from
[Telegram application registration](https://core.telegram.org/api/obtaining_api_id).
Use file mode 0600 and private directory mode 0700. The state directory's parent
must exist. Keep the API file outside the account directory and outside Git.
The TeleJibo skill keeps the file at `<dataRoot>/api.json`.

`--app-version <version>` is the application version Telegram shows for this session under
Settings, Devices (letters, digits, `.`, `+` and `-`, at most 32 characters). The skill passes
its package version; without the argument the session shows `development`.

Commands are JSON lines such as `{"method":"status"}`, `{"method":"contacts","offset":0}`,
`{"method":"logout"}` and `{"method":"close"}`. Authorization events carry the
current QR link or password-required state. Contacts are ordered by your main chat
list (most recent conversation first), then the rest. A page is sent at once and
again as each contact's details arrive; `"complete": true` marks the one where every
contact has been answered (a failed lookup counts). For each contact shown, an
`avatar` event carries its small profile photo (JPEG, base64, at most 64 KB) once;
only files inside TDLib's own photo and file directories are read. Lines are at
most 128 KB. Keep QR links, passwords, contact and avatar events out of logs. See
`media/account.h` for the command and event definitions.

Use `{"method":"call.hangup","call_id":7}` to end a known call. Omitting
`call_id` cancels an outgoing attempt before the face has its ID. Repeated
requests for the same call, including after it ends, are safe.

Pending call events distinguish server creation (`is_created`) from the
recipient acknowledging the request (`is_received`). A discarded call carries
an allowlisted `discard_reason`; `declined_or_busy` covers both because TDLib
maps them to one reason. Failed requests carry a fixed `operation` name and,
where present, a numeric Telegram error code. Raw Telegram error text and
discard objects are kept in the helper.

The helper refuses calls by default. The TeleJibo skill always starts it with
`--pipe-media`; calls are then gated by `media.ready` (below), which the skill
sends only while it holds the camera, microphone and speaker. Media flows over
private inherited pipes, never files:

| fd | Direction | Format |
| --- | --- | --- |
| 3 | to helper | microphone, S16LE stereo 48 kHz, 10 ms frames |
| 4 | from helper | decoded call audio, same format |
| 5 | to helper | camera, one of two record kinds (below) |
| 6 | from helper | received video: `JIVF`, little-endian uint32 width and height, I420 |

The camera pipe carries records, all integers little-endian uint32:

| Record | Layout | Meaning |
| --- | --- | --- |
| `JIWM` | length, stream serial, piece index, then `length` bytes (at most 1 MiB) | a piece of the camera's live WebM (VP8) stream |
| `JICF` | width, height (320, 240), then I420 | a decoded preview frame (the fallback) |

A WebM stream is the records of one serial, index 0 upward with none missing. The
helper reads its VP8 frames (`media/webm-reader.h`) and hands them to the call
already encoded (`CameraEncoder` in `media/platform.cpp`): nothing is decoded or
re-encoded, and the call's own rate control cannot change them. A new serial is a
new stream and starts with a keyframe. The hardware encoder cannot be asked for a
keyframe, but it makes one about every two seconds (measured on a robot: 1280x720,
about 29 frames a second, about 2.9 Mbit/s, a keyframe every 60 frames). When the
far side asks for one, or the call falls more than about a second behind and the
waiting frames are dropped, sending simply continues to the next keyframe. Only if
a piece is missing, the stream is unreadable, or no keyframe comes within four
seconds does the helper emit `{"event":"camera","state":"restart"}` (at most once
per two seconds), and the skill starts a new stream. With `--pipe-media` the robot offers VP8 only, since the
camera stream is VP8; this holds for the `JICF` fallback too.
`JICF` frames are encoded by the stock VP8 encoder; the newest complete frame is
used and the header lets the helper find the next whole record after a partial one.

Calls stay refused until the app sends `{"method":"media.ready","enabled":true}`,
which it does only after its microphone has delivered audio and the camera is
known to be there. The helper sends no camera until `{"method":"call.camera","enabled":true}`;
the skill sends that as soon as a call connects, and the person can turn the camera off and on
with the call's camera button. Stale input is discarded
when a call starts or the camera is switched on, and output queues are bounded and
drop rather than block. Microphone input is a small jitter buffer: it starts playing
once 60 ms waits; running dry means a new 60 ms wait, counted as an underrun when
audio comes back (the end of a call is not one). More than 250 ms waiting is trimmed
back to 60 ms at once, and more than 100 ms for a second in a row loses one frame, so
delay left by a stall drains away. Microphone and speaker frames follow a steady 10 ms
clock that does not fall behind by each frame's own work.

`media_stats` (every five seconds during a call) reports what is received,
`microphone_underruns` and `microphone_dropped_frames` for the call so far, and,
for the camera, `camera_mode` (`stream` or `frames`), `camera_sent_frames`,
`camera_waiting_frames`, `camera_restarts`, `camera_overflows`, the stream's size
and `camera_target_bps` (what the call would like to use; the stream is fixed).

`--synthetic-media` instead enables pattern/tone capture and headless receive
sinks for development with a consenting contact; it does not access robot
peripherals and cannot be combined with `--pipe-media`. `--relay-only` disables
direct P2P.

Account state includes an encrypted TDLib database and its local encryption key;
protect the whole directory. Logout removes that directory while preserving the
separate API file. Audio/video is processed in memory without a recording feature.

`--require-heartbeat` closes the helper after five seconds without a `ping`.
