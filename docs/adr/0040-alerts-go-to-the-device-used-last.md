# 40. Alerts go to the device used last

Date: 2026-12-30
Status: accepted (reverses ADR 24's routing by who drove the turn, and its Mac takeover); amended 2026-12-30 (an
alert ignored for 5 minutes also goes to the phone)

## Context

ADR 24 sent a session's alert to the device its last message came from, and sent none for a session
driven in the terminal. That held while the terminal was the desk and the phone was away from it. With
Portkey open on a Mac, an iPad and an iPhone, all three are the same person moving about. Over three
days, 4 of the last 8 alerts on the iPhone were meant for another device, 3 on the Mac came 13 to 18
minutes late, and two sessions waited 3h38m and 5h40m without any.

"Connected" stood for "someone is watching". A phone locks itself, but an app on a desk stays visible and
connected in an empty room, so it held its alerts back and marked its open conversation read.

## Decision

- **Any session that needs its owner alerts**, whoever started the turn. The exception is someone at the
  terminal (ADR 19), where the alert waits.
- **One device gets it at first: the one used last.** A touch, key, scroll or pointer move is a use; a page that
  connects by itself is not, and says when it was last used.
- **Someone is there for 2 minutes after a use.** Until then the alert waits, and the monitor offers it again
  every tick.
- **An alert ignored for 5 minutes is passed on to the phone.** Ignored means nothing was used since it went
  out, the terminal included: its owner has left that device behind, and the phone is the one they carry.
- **On a desk, a reply is read once something is done after it arrived.** A phone that is on has someone looking.
- **Each push names the sessions still waiting**, and the device closes the notifications of all others. Only
  a push can do that: iOS wakes the worker for nothing else.

How it works is in [docs/notifications.md § Where an alert goes](../notifications.md#where-an-alert-goes).

## Rejected

- **Every alert to every device**: each has to be cleared as often as there are devices.
- **Routing by session**: right only while its owner stays where the message was sent from.

## Consequences

- After leaving a desk without touching the phone, alerts reach the phone 5 minutes late until it is used.
- An alert can come up to 2 minutes after a session stops, when its owner had just been active elsewhere in
  the app.
- A device still running an older page doesn't report use, so it is alerted while open until it updates.
