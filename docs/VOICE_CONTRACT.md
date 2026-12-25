# Voice contract: the apps ↔ the backend ↔ LiveKit

**Document version:** 1.2.0 (2026-12-25)
**Owner:** the TheWiredV1 monorepo. An app implements this contract; it does not change it.
**In code:** `services/backend/src/routes/voice.ts`, `services/voicePeople.ts` and `workers/temporaryChannelSweep.ts` there; `client/src/lib/webrtc/`; `packages/core/src/voice/identity.ts`; `packages/shared-types/src/voice.ts`.

This document is normative and says what the code does. MUST / SHOULD / MAY are RFC-2119. Two neighbours: [E2EE_CALLS.md](./E2EE_CALLS.md) is how media is encrypted, and [DM_WIRE_CONTRACT.md](./DM_WIRE_CONTRACT.md) §2 is how a call is offered and how a media key travels. `VOICE_VIDEO_PLAN.md` was written before any of this existed and does not describe it.

---

## 1. Rooms

| Room | Name | Participants |
|---|---|---|
| Voice or video channel of a space | `<spaceId>:<channelId>` | up to 100 |
| 1:1 call | `dm:<roomId>`; `roomId` is the pubkey of a secret made for this one call | 2 |

- The backend makes the room when somebody asks for a token, and names it in the answer. An app MUST use the `url` and `roomName` it was given, not build them.
- A new space cannot be called `dm` or have a colon in its id, so a channel never looks like a call.
- `voice` and `video` channels are the same kind of room with the same rights. The type only says what to draw: the desktop offers the camera button in a `video` channel only.
- Voice needs the platform's backend. A space that lives on a relay alone (NIP-29-native) has none.

## 2. Tokens

Both routes take NIP-98 through the gateway and answer `{ data: { token, url, roomName } }`.

**`POST /voice/token`** `{ spaceId, channelId, supportsE2EE: true, device? }`. Checked in this order:

| Must hold | Otherwise |
|---|---|
| Signed in | 401 `UNAUTHORIZED` |
| The body is well-formed; `device`, if sent, is one of §3 | 400 |
| `supportsE2EE: true` (while `VOICE_REQUIRE_E2EE` is on, the default) | 409 `E2EE_REQUIRED` |
| Member of the space | 403 `FORBIDDEN` |
| The channel exists, and they may view it | 404 `NOT_FOUND`, the same for both: a hidden channel stays hidden |
| It is a voice or video channel | 400 `BAD_REQUEST` |
| CONNECT in this channel, and not banned | 403 `FORBIDDEN` |

**`POST /voice/dm-token`** `{ partnerPubkey, roomId, supportsE2EE: true }`. The first request binds the room to its two people for as long as a token lives; anyone else gets 403. Calling yourself is a 400. There is no `device` here: in a call everybody's identity is the bare pubkey.

What a token gives:

- One identity (§3) may enter one room.
- It lives one hour. That limits joining, not staying: LiveKit keeps giving a connected app a fresh one to reconnect with.
- What may be published. In a channel it follows from the person's permissions there at the time of asking, and changes while they are in the room when they are muted (§8). In a call both people may publish all four sources.

| Permission | LiveKit sources |
|---|---|
| SPEAK | `microphone` |
| VIDEO | `camera` |
| SCREEN_SHARE | `screen_share`, `screen_share_audio` |

- Everybody may receive everything and send data messages (§6), also somebody who holds none of the three. Only somebody who is muted sends nothing at all.

## 3. Identities

A participant's LiveKit identity is **`<pubkey>`**, or **`<pubkey>:<device>`** for an app that sent `device` with its token request. The device is a kind, not an id: `desktop`, `phone`, `tablet` or `web` (`VOICE_DEVICES`).

LiveKit has room for an identity once. When it joins again, the earlier connection is closed with `DUPLICATE_IDENTITY`. So with the bare pubkey a person's second device takes the seat of the first. With device identities a phone and a desktop sit side by side; two devices of the same kind still replace each other.

*Why kinds and not ids:* one person can take at most five seats in a room for 100, nothing tells one installation from another, and an app that comes back after a crash takes the place of its own ghost.

### 3.1 Reading an identity

Every app, and the backend, MUST:

- take the person out with `voiceIdentityPubkey(identity)`: all of it up to the first colon. Never test `identity === pubkey`, and never require 64 hex characters of the whole.
- treat the device part as opaque. One it does not know is still that person.
- keep by the **whole identity** what belongs to a device: tracks, tiles, frame keys, mute flags, connection quality.
- keep by **person** what belongs to a person: name, picture, how many are here, volume, moderation, Listen Together.

`@ishtarservices/core` exports `voiceIdentityPubkey` and `voiceIdentity`. The backend has its own copy in `lib/voiceIdentity.ts`; a test compares the two.

### 3.2 When an app may ask for a device identity

**No app asks yet.** An app MAY send `device` only when both of these hold:

1. **Every app version still in use reads both forms**, of an identity (§3.1) and of a key envelope (§5):
   - It files every frame key it receives under sender **and** device, which is the identity `voiceIdentity(sender, envelope.device)`. Under the sender alone, the key of one device would take the place of another's.
   - It tells `core` so: `parseDMWire` and `parseMediaKeyEnvelope` give out `v: 2` only to a caller that passes `deviceKeys: true`. An app that raises `core` and does nothing else goes on dropping `v: 2`, as before.

   Desktop versions up to 0.8.3 read neither. They have no name for such a participant, and neither side ends up with the other's frame key, so the two cannot hear each other.
2. **Everything on the server that acts on people in a room acts on each of their identities.** `services/voicePeople.ts` does; anything new that reads participants has to go through it or through `voiceIdentityPubkey`.

An app that asks MUST also:

- read its own identity from the room once it is connected. A backend from before this contract ignores `device` and gives the bare pubkey.
- hand the device part to its key manager (`myDevice` in `ChannelKeyManager`), so that its envelopes are `v: 2` (§5).
- find its own tile and its own speaking ring by its own identity, not by its pubkey.
- settle which of a person's devices leads a Listen Together session.

### 3.3 Being replaced

After `DUPLICATE_IDENTITY` an app MUST NOT rejoin by itself. Two devices that both do would throw each other out for ever. The desktop goes back to the channel's join screen.

## 4. What participants see of each other

- LiveKit's `name` is the pubkey again. Apps show the person's kind-0 profile.
- LiveKit tells everybody which sources somebody publishes, whether these are muted and encrypted, who is speaking, and how good a connection is.
- There are **no attributes and no metadata**. A token does not allow them, and LiveKit refuses a participant that sets its own.
- So nobody can see that somebody raised a hand or deafened themselves, and an app MUST NOT show either about others. Sharing such a state starts with a change here.

## 5. Frame encryption

Every room is end-to-end encrypted and there is no plaintext mode ([E2EE_CALLS.md](./E2EE_CALLS.md)). For identities that means:

- LiveKit looks a frame key up by identity, so each device encrypts with a key of its own.
- A media-key envelope (kind 20016) is sealed to a person, and all of that person's devices read it. An app sends one per person, its own other devices included, not one per device.
- The signature on the seal says whose keys they are; the envelope can only name one of that person's devices. `v: 1` is the sender's bare identity. `v: 2` has a `device` and is `<sender>:<device>`. The keys are filed under that identity (§3.2).
- An app drops an envelope whose version it does not know. That is why a device means a new version and not one more field on `v: 1`: an app that overlooks the field would put the key in the place of the bare identity's good one.
- A new key is due when a person's **last** device leaves. The devices that stay could read the envelope of the next key anyway.
- An envelope lives 45 seconds on the app relay, so an app that was cut off from it may have missed some. An app MUST make up for that: hand its key to everybody again when that connection was gone for more than 30 seconds, answer a member's key with its own, and hand its key to a member whose media can't be decrypted, or of whom no key has arrived since they joined. How often, and to whom not: [DM_WIRE_CONTRACT.md](./DM_WIRE_CONTRACT.md) §2, "Media keys that were missed".
- An envelope does not prove that its sender is in the room. An app MUST NOT answer anybody LiveKit does not list there at that moment.
- Calls derive their keys from the invite, for bare identities only.

## 6. Data messages

Reliable LiveKit data packets, encrypted with the sender's frame key like media. A plaintext one MUST be dropped. One topic is in use, `listen-together` (`packages/shared-types/src/listenTogether.ts`).

The sender is the person in the participant's identity, never a pubkey written in the message. Somebody has left when their last device has.

## 7. Who is in a channel

**`GET /voice/rooms/:spaceId`** → `{ data: [{ channelId, participantCount, participants: [{ pubkey, name }] }] }`, for members of the space, about the channels they may view.

- It lists and counts people, not devices. When LiveKit does not give the list of a room, `participants` is empty and the count is LiveKit's own, which counts devices and is some seconds behind.
- The desktop asks every 15 seconds while a space is open.
- An app MUST NOT publish an event that says where somebody is. Desktop versions up to 0.8.3 sent a public kind 10312 with the space and the channel in it on every join, and an empty one on leaving. Nothing ever read them.
- **What these versions left behind.** Somebody who quit, crashed or was kicked never sent the empty event, so the last channel they were in stayed public. The desktop takes that back once. Half a minute after signing in it asks every relay it publishes to for the account's kind 10312, and replaces one that names a channel with an empty one. A relay that does not answer, or does not take it, is asked again after the next sign-in. Two things it leaves alone:
  - the event of another app. There is one per person for all apps together, and with others the `a` tag is `30312:<pubkey>:<id>`; ours was `30312:<spaceId>:<channelId>`.
  - an account with a remote signer (NIP-46). The signer may ask its owner before it signs, and nothing tells the app whether it would. There the event stays until something else replaces it.
- **What relays still see** is that frame keys are handed out (§5). When somebody joins, when a person has left, every 30 minutes, after a reconnect and when keys were missed, the apps in a channel send each other gift wraps (kind 1059), one for each receiver: to the app relay and to the space's host relay, and to the receiver's own DM relays if the app relay does not take it. From the outside a wrap names its receiver and says that it expires after 45 seconds, and the relay knows whose connection it came over. It names neither the space nor the channel. But a relay that looks for it can tell that these people are in voice together.

## 8. Moderation

**`POST /voice/kick`** `{ spaceId, channelId, targetPubkey }`
**`POST /voice/mute`** `{ spaceId, channelId, targetPubkey, trackSource: "microphone" | "camera" }`

- Both need MUTE_MEMBERS in the whole space (granted for one channel it does not count) and a role above the target's; otherwise 403.
- Both act on **every device** of the person. `targetPubkey` may be a whole identity, which is what an older app reads in the room; it is taken for its person.
- 404: the person is not in the room, or does not publish that source.
- When it fails for one device, the others are done all the same and the answer is an error. Asking again is safe.
- A mute turns the source off once. The person can turn it on again.
- A kick is not a ban.

**What else reaches into a room.** Moderation of a space ([MODERATION.md](./MODERATION.md)) is about people wherever they are, so it covers the rooms they are in, with every device:

- Banned, removed from the space, or suspended by the operator: taken out, and refused a new token. A suspension also ends their calls.
- Muted for a time, in the space or in this channel: they stay and listen, and send nothing, neither media nor data messages. LiveKit takes down what they were sending. An unmute, or the end of the time, gives back what their permissions allow.
- A channel or a space is deleted: its rooms end, for everybody.

An app hears of all of it from LiveKit: it is removed (`PARTICIPANT_REMOVED`), the room is over (`ROOM_DELETED`), or its permissions change. It MUST NOT rejoin by itself after the first two. The backend does each at the moment it is decided, and looks at everybody in every room again every 5 seconds: a token stays good for its hour, so somebody who was taken out can come back with it, and is out again within about that long.

## 9. Temporary channels

A voice or video channel can be made with `temporary: true`. It is set once: an edit does not change it. For any other type the flag means nothing, and such a channel is never removed.

- The backend removes the channel after ten minutes without a room. It looks once a minute.
- "Without a room" means that LiveKit lists none. LiveKit closes a room 20 seconds after the last participant left, or 5 minutes after it was made for a token that nobody used. The number of participants LiveKit gives with a room is not used: it is seconds behind, and a room people have just entered says 0.
- A new channel gets its ten minutes too, from the first look that finds it.
- While LiveKit cannot be asked, nothing is removed. After a gap of more than three minutes, LiveKit's or the backend's, the count starts again.
- Right before it removes a channel, the backend asks LiveKit for that one room again. A channel somebody has just entered stays, and has ten minutes again after they leave. What this does not catch is a token that is being made at that very moment: its room does not exist yet, so the channel goes, and the person comes into a room that is not in the list any more.
- It goes the way a channel goes that a person deletes: the others keep their order, members' apps are told to fetch the list again, and a room that has opened for it by then ends.
- Apps clean up nothing. Desktop versions up to 0.8.3 call `POST /voice/cleanup-temporary` when they leave a channel. The route is gone; they ignore the 404.

## 10. Limits

| What | Limit | Set by |
|---|---|---|
| Participants in a channel room | 100 | the backend, when it makes the room |
| Participants in a call | 2 | the backend, when it makes the room |
| Seats of one person in a channel | 5: the bare identity and four kinds | §3 |
| Life of a token | 1 hour | the backend |
| Room that nobody joined | 5 minutes | the backend, when it makes the room |
| Room that everybody left | 20 seconds | LiveKit |
| Temporary channel without a room | 10 minutes | the backend (§9) |
| Keys in one envelope | 4 | `parseMediaKeyEnvelope` in core |
| Age of an envelope when it arrives | 120 seconds either way | the key manager |

## 11. Who enforces what

| Rule | LiveKit | Backend | App |
|---|---|---|---|
| Who gets in | wants a token | decides, when it is asked for one | hides what would be refused |
| What somebody may publish | yes, from the token | decides | hides the buttons |
| Media is encrypted | no | only has the app's word (`supportsE2EE`) | **yes**: drops plaintext data, marks plaintext tracks, ends a call with somebody who sends them |
| Whose frame key it is | no | no | **yes**, by the seal's signature |
| Two people in a call | two seats | binds the room to the pair | derives keys that only these two can |
| Kick, mute | carries it out | right, rank, every device | asks |
| Ban, timed mute, suspension | carries it out | on every device at once, and again every 5 seconds | shows it, stays out |
| Temporary channels | closes the empty room | removes the channel | nothing |

What that leaves open: in a channel an app gives its key to everybody LiveKit lists. Somebody the backend lets in by mistake does hear, under their own name and on everybody's screen. Somebody let in under another person's identity hears nothing, because the key is sealed to that person.

## 12. What every app must do

1. Send `supportsE2EE: true` only if it encrypts, and join with the `url` and `roomName` of the answer (§1, §2).
2. Read identities as in §3.1, and not ask for a device identity before §3.2 allows it.
3. Not rejoin by itself after `DUPLICATE_IDENTITY` (§3.3).
4. Look people up by pubkey, and show nothing about them that §4 does not carry.
5. Send one media-key envelope per person, accept `v: 1` and `v: 2` and file the keys under sender and device (§3.2), drop any other version, make a new key when a person's last device leaves, and make up for keys that were missed (§5).
6. Take the sender of a data message from the participant, and drop plaintext ones (§6).
7. Count people, not participants, and publish no event that says where somebody is (§7).
8. Send the pubkey to kick or mute somebody, and leave the devices to the backend (§8).

## 13. Document history

- **1.2.0 (2026-12-25)** — bans, timed mutes and suspensions reach into rooms, and a deleted channel or space ends its own (§8). Somebody muted sends no data messages either (§2). Nothing changes about rooms, tokens or identities.
- **1.1.0 (2026-12-24)** — an app makes up for media keys that were missed (§5, §12). Nothing changes about rooms, tokens or identities, and no event is new.
- **1.0.0 (2026-12-24)** — first version. New with it: device identities, readable by the backend, `core` and the desktop, and asked for by no app (§3); `v: 2` of the media-key envelope (§5); kick and mute for every device of a person (§8); the backend removes temporary channels (§9); no public event says where somebody is any more, and what old versions left behind is taken back (§7).
