# TeleJibo

Bring a familiar face to Jibo. TeleJibo puts your Telegram video calls on
Jibo's screen, with a swipeable contact list, simple call controls and head
tracking that follows you as you move. Link your account by scanning a code,
then tap a contact to call, ask Jibo to call someone by name, or answer a
friend, even while TeleJibo is closed if you switch that on.

TeleJibo needs BEam 3.2.0 or newer.

![TeleJibo contact list and video call, illustrated with fictional demo contacts](banner.png)

## Using it

1. Install **TeleJibo** from BEacon's **Store → Skills** (or **⋮ → Upload
   ZIP** with a release's `TeleJibo.zip`). It becomes the first button in the
   main menu. You can also say "Hey Jibo, open TeleJibo" or "Hey Jibo, video
   call" (voice launch has not been tested on a robot yet).
2. Open it. Jibo shows a code: on your phone open Telegram, go to **Settings →
   Devices → Link Desktop Device** and scan it. Accounts with a two-step
   password are asked for it on Jibo's keyboard.
3. Your contacts appear, most recent conversations first. Swipe sideways for
   more. Tap someone to call them.
4. During a call: **Mute**, **Camera**, **Look at me** (Jibo turns to follow
   your face), **End**, and a button for the picture's shape: **Automatic**
   follows the caller's video, **Landscape** and **Portrait** keep one layout.
   Camera and head tracking start on when the call connects. A small picture
   of your own camera sits in a corner; tap it to hide it for that call.
   **Look at me** aims at about eye height. If Jibo looks too high or too low
   for you, add `"lookRaise": 2` (centimetres above the tracked head; default 4,
   negative is lower) to `settings.json` (see Privacy) and restart TeleJibo.
5. **Settings** (top right):
   - **Ring when closed** (off by default): keep Telegram connected while
     TeleJibo is closed, so an incoming call opens TeleJibo and rings.
   - **Orientation**: the same Automatic / Landscape / Portrait choice.
   - **Sign out** signs the robot out of Telegram.

By voice (not yet tested on a robot): "Hey Jibo, video call Anna" finds the
contact and asks **Video call?** before dialling; say yes or no, or tap. A name
that is heard slightly off ("Kasper" for Casper) still finds the closest
contact, and you confirm it the same way. While
a call rings you can say "answer" or "decline".

With **Ring when closed** off, calls only come in while TeleJibo is open. With it
on, Jibo rings whenever BEam lets TeleJibo take the screen; a call that could
not be shown (an alarm was going off, say) is noted on the contacts screen.
During a call TeleJibo asks Jibo not to switch to another skill.

Video goes out at Jibo's camera quality, 1280x720, straight from his hardware
encoder without being re-encoded, at about 30 frames a second. It uses a fixed
rate of about 3 Mbit/s; on a weak connection the picture may stutter. If the camera stream is not
available, TeleJibo falls back to slower preview pictures.

## Privacy

TeleJibo runs on the robot and connects to Telegram. Your session is stored
encrypted in the skill's own folder of Jibo's storage
(`/opt/jibo/Knowledge/telejibo/account`) and is removed by **Sign out**. Your
settings are in `settings.json` in `/opt/jibo/Knowledge/telejibo`, next to `account`;
TeleJibo writes nowhere else. TeleJibo 0.2.8 and older kept the session elsewhere
(`/opt/jibo/Knowledge/beacon/custom-skills/telejibo`): sign in again, remove the old
TeleJibo entry under Telegram **Settings → Devices**, and delete that old folder if you like.
Calls are not recorded. Like Telegram's own apps, a call may connect straight to
the other person's device, which then sees your robot's network address; the
**Calls** privacy setting in Telegram controls that. The camera, microphone and
speaker are opened only to prepare or run a call, never in the background: with
**Ring when closed** on, only the Telegram connection stays up, and nothing is
captured until you answer. Jibo listens for a spoken answer only while a
question is on screen (an incoming call, or "Video call?"); spoken answers and
launch phrases go through Jibo's normal speech recognition.

## Permissions

BEacon asks you to agree to these when you install TeleJibo:

- **Microphone**: your voice in calls, and spoken answers such as yes, no, answer
  and decline, only while TeleJibo is open.
- **Camera**: your video in calls, and the small picture of yourself, only while
  TeleJibo is open.
- **Background**: the **Ring when closed** setting, so an incoming call can open
  TeleJibo.
- **Run programs**: TeleJibo's bundled Telegram program (built from TDLib and
  tgcalls; its source is in this repository) and Jibo's own `arecord` and
  `gst-launch` for call sound. Jibo's browser cannot make Telegram calls itself.
  BEacon describes this permission as full access; install TeleJibo only from a
  source you trust.
- **Jibo's own services**: the preview-picture fallback, which asks the robot's
  media service for pictures when the live camera stream is not available.
