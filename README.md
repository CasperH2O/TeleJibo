# TeleJibo

Make and answer one-to-one Telegram video calls on Jibo. Tap a contact on his screen or ask him to call someone by name. Jibo can follow your face as you move during the call.

TeleJibo needs BEam 3.2.0 or newer. It is an unofficial app and is not made by Telegram.

![TeleJibo banner showing a video call on Jibo’s face](banner.png)

## Getting started

Install **TeleJibo** from **Store → Skills** in BEacon, then open it from Jibo’s main menu.

On your phone, open Telegram and go to **Settings → Devices → Link Desktop Device**. Scan the code on Jibo’s screen. If your account uses two-step verification, Jibo will ask for your password.

## Making and receiving calls

Tap a contact to call them. Swipe sideways to see more contacts. You can also say “Hey Jibo, video call Anna”. Jibo asks you to confirm the contact before calling. If a call can’t connect, Jibo shows a message and gives you the option to try again.

When a call rings, tap **Answer** or **Decline**, or say just “answer”, “accept” or “pick up” to answer, or “decline” or “no” to decline. While a call rings, and while Jibo asks you to confirm a contact, he listens without “Hey Jibo”. A ringing call ignores everything else, so “okay”, “yes” or other talk in the room will not answer it.

When a call connects, your camera is on and Jibo follows your face. Tap **Camera** or **Look at me** to turn them off.

Calls ring while TeleJibo is open. If nobody uses the contacts screen for a minute, TeleJibo closes and Jibo goes back to what he was doing, so to wait for a call, turn on **Ring when closed** in Settings. Then Jibo opens TeleJibo and rings when someone calls.

## Privacy and permissions

TeleJibo does not record calls. Your Telegram sign-in is kept in TeleJibo’s data folder on Jibo, with its key stored right next to it, so anyone who can read Jibo’s files could use it. Use **Sign out** in Settings to unlink him. Uninstalling TeleJibo does not sign Jibo out of Telegram or remove TeleJibo’s data folder on Jibo (your sign-in, your contacts’ pictures and your settings), so sign out first. You can also remove Jibo under **Settings → Devices** in Telegram, which is also where a sign-in from an older TeleJibo may still be listed. Depending on your Telegram call privacy settings, the other person may see your network address.

BEacon asks for **Microphone** and **Camera** access so people can hear and see you on calls. Spoken answers use Jibo’s usual speech recognition. **Background** lets TeleJibo receive calls with **Ring when closed** enabled. The microphone and camera stay off while TeleJibo waits for a call in the background.

**Run programs** lets TeleJibo start the software it needs for Telegram calls and audio: its own Telegram call program (its source is in this repository, and each release is built from it by a public GitHub workflow) and Jibo’s own arecord and GStreamer for call sound. Telegram’s calling engine cannot run inside a skill. BEacon labels this permission as full access. **Jibo’s own services** lets TeleJibo use camera preview pictures if the live camera feed is unavailable.
