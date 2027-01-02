# Moderation

What each moderation action stops, who may use it, where it is enforced and what
is recorded. If the behavior differs from this document, the behavior is the bug.

There are two separate layers:

- **Space moderation**: a space's creator, admins and moderators act on its
  members. It ends at the space's edge.
- **Platform moderation**: the people in `ADMIN_PUBKEYS` act on accounts and
  posts across this server.

## The actions, softest first

| Action | Layer | They still… | They can't… | Ends |
|---|---|---|---|---|
| **Delete a message** (kind 9005) | space | everything else | get the message back: its id stays refused | never |
| **Mute in a channel** | space | read the channel, listen in voice, post elsewhere | post, react, vote or speak there | on its own |
| **Mute in the space** | space | read everything, listen in voice, delete their own messages, report, leave | post, react, vote, speak, or use a role's powers | on its own |
| **Kick** | space | come back with an invite, or at once if the space is open | stay in now | at once |
| **Timed ban** | space | use the rest of the platform | read, post, join, or be in voice | on its own |
| **Ban** | space | use the rest of the platform | read, post, join, or be in voice | when lifted |
| **Remove a post / release** | platform | everything else | publish that event again | when restored |
| **Shadow** | platform | post as usual, and are not told | reach anyone: only they see what they post | when lifted |
| **Suspend** | platform | read, delete their own content, report, delete the account | post, message, join or create spaces, upload, call; and nobody else sees what they posted before | when lifted |

A "soft ban" is one of these, depending on what is wanted: a **mute** (quiet, but
still in), a **kick** (out, free to return), a **timed ban** (out for a while), or
for the platform a **shadow** (posting to nobody).

A second ban on the same person replaces the first, so a ban can be made shorter
or longer. The same goes for a mute in the same place. Not by someone below the
person who made the first one, though (see [Who may act](#who-may-act)).

## Space moderation

### Who may act

Two conditions, both checked by the server on every request:

1. **The permission.** `BAN_MEMBERS` (ban, unban), `MANAGE_MEMBERS` (kick),
   `MUTE_MEMBERS` (mute, unmute, voice kick, voice mute), `MANAGE_MESSAGES`
   (delete someone's message). The creator and the Admin role have them all.
2. **The rank.** The actor's highest role must stand above the target's highest
   role. Nobody acts on the creator, on an equal, or on themselves. The creator
   acts on everyone. Lifting a mute counts as acting on someone.

**What someone above you decided stays.** A ban or a mute is lifted or replaced
only by the person who made it, by an equal of theirs or by someone above them.
The rank of the target can't settle this, because someone who is banned holds no
role. It goes by the roles of today: whoever left the space or lost their role
stands above nobody. It is judged in the same turn as it is done, so it is always
about the decision that stands. The refusal is `403 DECIDED_ABOVE`.

One action goes by the permission alone: deleting a message is about the message,
whoever wrote it.

Roles are ordered by `position` (0 is the top). The default Member role is always
last, and a new role is placed directly above it: a role below Member would
outrank nobody, so its holders could not use the powers it was given.

A muted or banned moderator loses the powers with it. Nobody lifts their own mute.

A role that was taken away stays away. An invite that gives a role does so only
while the person who made it could still give it themselves, and a role can be
given only to someone who is in the space.

Invites follow the same rule. Whoever may create them (`CREATE_INVITES`) sees and
revokes their own; everyone's takes `MANAGE_INVITES`. Even then, the list leaves
out an invite that gives a role the reader could not give, because whoever has
the code has the role.

A ban holds the invites the banned person made: one of them would let them
straight back in as a second account. While the ban stands such an invite admits
nobody, shows no preview (in the app or on the share page, `/invite/<code>`) and
is on nobody's list. It answers as one that was revoked does (404 `NOT_FOUND`),
whoever asks and whatever else is true of it: the ban is looked at where a
revocation is, before the expiry and the uses. So a link doesn't tell anyone who
is banned. Whoever may revoke it still can, by its code; to anyone else who
tries, it isn't there. When the ban is over it works as before. A kick and
leaving leave a person's invites as they are.

### Where it is enforced

Membership has two sources (`app.space_members` and `relay.group_members`); a
member is anyone in either, **minus the active bans**. Every layer asks that same
question, so a ban holds even while a membership row is still there.

What is decided about someone and their joining take turns, for each person in each
space (`takeTurn` in `services/membershipService.ts`): bans, mutes, kicks, lifting a
ban, every way to join, leaving, and a role that is given (by a moderator, or for an
answer in onboarding). So a join that was under way when they were banned leaves
nothing behind for when the ban is over. A role is given in the same turn in which
the person is found to be in the space: one that was on its way when they were
kicked or banned goes with them, or is refused. And a kick never waits for the
person's own leaving while that waits for the kick.

| Path | Banned or kicked | Muted |
|---|---|---|
| Publish to the relay | refused (`nostr/membership_gate.rs`) | refused, except kinds 5, 9022 and 1984 |
| Read from the relay (REQ, search) | nothing of the space (`db/membership_source.rs`) | unchanged |
| Live subscription already open | stops with the backend's kind 20900 nudge, in a relay group with the removal itself (9001); 30 s at worst | unchanged |
| A message that @mentions them | not served, no push | unchanged |
| Relay join request (9021), being added (9000) | refused while banned | – |
| Join, invite, own space list, member list, space API | refused or left out (banned); open again after a kick | reads open; anything that needs a permission is refused |
| Whose public posts the space's feeds show (its members, its "feed sources") | left out, in a feed that is already open too. A banned person can't be made a source (409 `TARGET_BANNED`); a kick leaves a source one, since a source need not be a member | unchanged |
| Voice token | refused | granted, listening only: no microphone, camera, screen or room data ("listen together") |
| A voice room they are already in | taken out at once | loses the microphone, camera and screen at once |
| Deleting others' messages (9005) | refused | refused |

A mute in one channel also covers what names no channel itself: untagged chat
belongs to the default chat channel, and a reaction or a vote to the channel of the
message it answers (`Posting` in `nostr/channel_gate.rs`). In an
[encrypted space](./E2EE_SPACES.md) the server can't tell which channel a post is
in, so there only a voice channel can be muted by itself.

A `p` tag in a space says who is mentioned, answered or added, not who may read
the event. Only a few kinds are shared by name, such as a track (`SHARED_KINDS` in
`nostr/access.rs`, [MUSIC_VISIBILITY.md](./MUSIC_VISIBILITY.md)). A removal is one of
them, so that the person removed can tell.

**Voice.** LiveKit checks a token only when someone joins, and a token stays good
for its hour even after its holder was removed. So each action is applied to the
live rooms at once, to every device the person is there with
([VOICE_CONTRACT.md](./VOICE_CONTRACT.md) §3), and
`workers/voiceModerationSweep.ts` compares everyone in every room with their
standing every 5 seconds. Someone who returns on an old token is out again within
about that long, and a voice comes back the same way when its mute runs out.
Deleting a channel or a space ends its live rooms: afterwards nobody could be
taken out of them.

### Limits on channels and roles

An admin can also limit what members may do without acting on any of them: with
the settings of a channel, or by taking a right out of a role, everywhere or in
one channel. The relay holds these for every event (`nostr/post_rules.rs`,
`nostr/channel_gate.rs`); the apps only say so beforehand.

| Setting | Refused | Not affected |
|---|---|---|
| **Admins only** (channel) | everything posted there by anyone else, moderators included | reactions, votes, reading |
| **Slow mode** (channel) | a second message or poll before the interval is over | edits, reactions, votes, releases, articles |
| `VIEW_CHANNEL` denied in the channel | everything there | – |
| no `SEND_MESSAGES` | everything posted: messages, polls, releases, articles | reactions, votes |
| no `ATTACH_FILES` | a post that carries a file (an `imeta` tag) | links, releases |
| no `ADD_REACTIONS` | reactions (kind 7) | votes |
| no `READ_MESSAGE_HISTORY` | being served messages and polls from before they joined | everything after |

- **Who is never limited:** the space's creator, and whoever holds an admin role.
  Slow mode also spares whoever has `MANAGE_MESSAGES` in that channel.
- **Which right counts:** the order of [CHANNEL_LAYOUT.md](./CHANNEL_LAYOUT.md)
  § Permissions, the same on the backend (`services/channelAccess.ts`). A member
  who holds no role has the default role's rights. Where the space has no default
  role either, no right is missing; the channel's own settings still hold.
- **Where a post counts:** in the channel its first `channel` tag names. Untagged
  chat belongs to the default chat channel: the space's home channel when that is
  a chat channel, its first chat channel otherwise. A reaction, a vote or an edit belongs
  to the channel of the message it answers or replaces, whatever it says itself.
  A reaction or a vote in a space answers at most 8 messages; one that names
  more is refused (`invalid:`). Slow mode spares an edit only in the channel
  the message is in: one that names another slowed channel waits there like a
  message.
  A post that names no channel of the space answers to the rights in the whole
  space, and one sent to several spaces has to be allowed in each.
- **Slow mode** counts from the last message the relay took from that person in
  that channel, by its own clock (`relay.slow_mode_posts`). A message refused for
  any reason uses up nothing, and deleting one gives nothing back.
- **"Before they joined"** goes by when the relay got the message, not by the date
  its author put on it. It starts over for someone who left and came back.
- **Encrypted spaces:** the relay can't tell which channel a post is in, so what a
  channel sets doesn't hold there, only what the roles grant in the whole space.
  The app keeps to the channel's settings by itself.
- **Groups the relay runs itself** (NIP-29) have none of these settings.
- `EMBED_LINKS` is not enforced: it decides what the apps show, not what may be
  sent.

A put-back event ([below](#take-down-and-put-back)) skips all of it.

### What clients can read

- `GET /spaces/:id/moderation/me` → `{ member, ban: { expiresAt } | null, mutes: [{ channelId, expiresAt }], reports: { review, open } }`.
  Your own standing, for anyone signed in, banned people included. It never says
  who did it or the reason they wrote. `reports.review`: you are one of those who
  see [what is reported here](#reports-in-a-space), and `reports.open` is how much
  of it is open for you. A server that doesn't pass reports on to moderators has
  no `reports` in the answer.
- The relay's refusals: `auth-required: not a member of this group` (with
  ` (banned)` after a ban) and `restricted: you are muted in this space until <unix seconds>`.
  For the [limits](#limits-on-channels-and-roles), `restricted: ` and one of
  `you can't post in this channel`, `only admins can post in this channel`,
  `your role can't send messages here`, `your role can't attach files here`,
  `your role can't add reactions here`,
  `slow mode is on in this channel, you can post again in 12 seconds, at <unix seconds>`.
  A client that keeps unsent events must drop a refused one: sent again later by
  itself, it could be a message nobody meant to send any more.
- `GET /spaces/:id/permissions/me/channels` → `{ isAdmin, spacePermissions, channelOverrides }`:
  what a composer needs to say why before anyone types. `isAdmin` is who the
  limits don't apply to; the lists alone don't tell, because a role can hold every
  right without being an admin role.
- A join refused by a ban answers 403 `BANNED`.
- `/permissions/me` does not change with a mute: a mute ends without a nudge, so
  a client that only asks there would keep its composer closed.

**Keeping up.** An open client hears of a change from a kind 20900 nudge. The relay
passes it on once and never stores it, so a client reads the open space again when
its connection is back. A feed of people's public posts asks for them by name
(`authors`), one page at a time: that request is renewed whenever the list of people
moves. Without that, a page someone had filled stays empty after their ban.

A nudge is a reason to ask, never the answer. A space it calls deleted leaves the list
only when `GET /spaces/:id` answers 404 `NOT_FOUND`. A client that was closed has missed
the nudge: when it starts, it compares the list it stored with `GET /spaces/my-spaces`,
and tells what became of a space that is gone from it.

### API

All under `/spaces/:id/moderation`:

| Route | Body / query | Notes |
|---|---|---|
| `GET /bans`, `GET /mutes` | | active ones only |
| `POST /bans` | `{ pubkey, reason?, durationSeconds?, expiresAt? }` | neither time = until lifted. `durationSeconds` wins. `expiresAt` is unix seconds in the future, else 400 `INVALID_EXPIRY`. At most 3650 days |
| `DELETE /bans/:pubkey` | | |
| `POST /mutes` | `{ pubkey, durationSeconds, channelId?, reason? }` | at most 365 days. 409 `CHANNEL_SEALED` for a channel of an encrypted space, unless it is a voice channel |
| `DELETE /mutes/:muteId` | | 403 on your own, and on someone you don't outrank |
| `POST /kick/:pubkey` | `{ reason? }` | |
| `GET /reports` | `?limit&cursor` | `{ data, open, nextCursor }`: what is still open, the latest reported first, one entry per thing. `open` counts all of them |
| `POST /reports/:reportId/settle` | `{ outcome }`: `dismissed`, `deleted`, `muted` | closes the thing for the space. 404 when you don't see it, 409 `ALREADY_SETTLED`, `STILL_THERE`, `NOT_MUTED` |
| `GET /audit-log` | `?limit&cursor&action=ban,mute&target&actor` | `{ data, nextCursor }`, newest first |

A ban or kick also takes away every role the person held: a moderator who is let
back in starts as a member. `POST /spaces/:id/members/:pubkey/roles` answers 404
`NOT_A_MEMBER` for anyone who is out.

### The space audit log

`app.moderation_audit_log` with `space_id` set. Readable with `BAN_MEMBERS` or
`MANAGE_MEMBERS`. An entry holds ids and what a moderator typed as a reason,
never the text of a message.

`ban`, `unban`, `mute`, `unmute`, `kick`, `message_delete`, `voice_kick`,
`voice_mute`, `report_settle`, `role_create`, `role_update`, `role_delete`,
`role_assign`, `role_remove`.

- A moderator's delete goes straight to the relay, so the backend records it from
  the kind 9005 it ingests, once per author. Deleting your own message is not
  moderation and is not recorded.
- Changes to who may see a channel are deliberately not recorded: the entry would
  tell people about a channel they can't see. For the same reason a client must
  expect a `channelId` it can't resolve.
- `report_settle` shows only to those who outrank the person it is about: nobody
  learns from the log that they, an equal or someone above them was reported.
  The entry keeps the rank the person held when it was written
  (`details.targetRank`: the id of their best role, and whether they held an admin
  role), and a reader has to outrank that as well as what the person holds today.
  A ban, a kick and leaving take every role away, so today's rank alone would
  show the entry to their former equals. An entry without a kept rank, or one
  whose role was deleted since, shows to the creator alone.

### Reports in a space

What members report in a space reaches the people who look after it, besides the
[platform's admins](#reports). Each side has a copy of its own (`app.space_reports`
is the space's) and decides for itself: what the moderators settle stays open for
the admins, and the other way round.

**What reaches the space.** The reporter has to be a member of it. Then:

- a post, message or release that was sent there. The stored event says whose it
  is, and in which channel, whatever the report claims. One sent to several spaces
  reaches each of them;
- a person or a voice room, reported from the space (`["space", <id>]` on the kind
  1984, `spaceId` on `POST /reports`);
- a message this relay doesn't have, because the space's messages live on another
  relay or because its author took it back, by the reporter's word.

Never a private message, a report about the space itself or about whoever created
it, one from a guest, one judged `foreign`, or one by an account that is suspended
or shadowed. Those stay with the platform's admins.

**Who sees it.** The creator, admins, and whoever may delete messages, mute, kick
or ban, in the channels they can see; someone who may delete messages in one
channel only sees that channel's. In every case only what is about people they
[outrank](#who-may-act), so nobody sees a report about themselves. A message in an
encrypted space names no channel, and shows to those who moderate the whole space.

**What it says.** What was reported, the reasons, and how many people gave them.
Not who they are, nor the note they wrote: that is for the platform's admins. The
server has no text to show; a client opens the message by its id. `gone` says that
it isn't there any more, and is never said of a message this relay didn't have.

**What settles it.** `dismissed` (nothing to do), `deleted` or `muted`, at a
moderator's request and only when it is so. A kick or a ban closes everything about
that person in the space by itself, and deleting the message everything about that
message. Whatever way it went, the log gets a `report_settle` with the outcome.
A moderator's decision closes what that moderator sees. By a reporter's word the
same message can be on file under someone else too: that report stays open for
those who see it, and has a push of its own.

A decision holds. The same person can't bring back a post that was settled, or
within a day someone the moderators saw nothing wrong with. Someone else's report
opens it again.

**The push.** `space_report`, once per thing however many report it, to those who
would find it in their list, twenty people at most and the highest rank first. It
says the space, the kind of thing and the reason. More of them in one space fold
into one. `spaceReports` in the notification preferences turns it off, and so does
silencing the space. `reviewsReports` on each row of `GET /spaces/my-spaces` says
where someone's roles let them see reports, so an app can show the switch to those
people alone.

## Platform moderation

### Suspend and shadow

Both live in `relay.suspended_pubkeys` (`mode`), are lifted, never deleted, and
apply on the relay to the event's author **and** to the account a connection is
signed in as: a direct message is signed by a throwaway key, so its author alone
says nothing.

| | Suspended | Shadowed |
|---|---|---|
| Relay writes | refused, except deletions (5) and vanish (62) | accepted with a normal OK, served only to the author, except a moderator's delete (9005) |
| What they posted before | served only to the author, except what others need: see below | served only to the author |
| Direct messages | refused | answered OK and dropped; their own copy is kept |
| API writes | 403 `ACCOUNT_SUSPENDED` (`middleware/suspendedWriteGuard.ts`); every read and DELETE stays open, and so do reports, push and notification settings | accepted |
| API results, search, profiles | hidden | hidden |
| Voice rooms and calls | taken out, no new token | untouched |

What a suspended account posted stays stored and is back for everyone when the
suspension is lifted. Some of it stays readable meanwhile, because other people
depend on it (`hidden_by_suspension` in `nostr/moderation_gate.rs`): its deletions,
the keys it gave others to an encrypted space (4291), what it decided as a
moderator (9000 to 9022), and where it gets its mail (10002, 10050).

**What a suspended account is told.** The relay refuses with `blocked: this account
is suspended on this relay`, the API with 403 `ACCOUNT_SUSPENDED`, and
`GET /account/standing` answers `{ suspended: { since, reason? } }`. The reason is
the one the report gave, never the admin's note, who reported or who decided. It is
left out for `child_safety` and `illegal`, where it could warn someone the police
should hear of first. A shadowed account gets `{ suspended: null }`, like everyone.

A shadow is only worth something while it isn't noticed, which is why it leaves
voice and the API alone. It covers what someone writes, not the spaces they look
after: their bans, mutes and deletes there take effect for everyone and go into the
space's log.

An account in `ADMIN_PUBKEYS` can't be suspended or shadowed (409
`TARGET_IS_ADMIN`). Acting on an account closes every other open report about it
or its posts.

### What apps show from other relays

An app also reads relays this server doesn't run, where copies of a removed post
and everything of a suspended account stay up. It finds out what to leave out,
wherever it came from, in two steps:

```
GET  /moderation/hidden             { version, bits, slots: [number] }
     ?have=<version>                { version, unchanged: true } while it is still that one
POST /moderation/hidden/check       { hashes: [hash] }, 20 at most
                                    { version, hidden: [[hash, until | null]] }
```

A hash is the first 16 hex digits of the SHA-256 of `moderation/1/account:<pubkey>`,
`moderation/1/post:<event id>` or `moderation/1/address:<kind>:<pubkey>:<d>`. Its
slot is the number its first `bits` bits make. A hash whose slot isn't in `slots` is
not hidden, and nobody has to ask. There are 64 slots or more to each entry, so
that settles all but one in 64 at most. The app asks about the others, and is told
which of them are hidden. The version at an address is hidden when it is dated
`until` or earlier: a release its author publishes anew is not.

- The list itself is not given out. Keys and event ids are public: even a list of
  hashes could be matched against everything on the other relays, and would then be
  a directory of suspended people and of removed posts. The slots alone leave one
  wrong match for every 64 things tried, and asking about the rest runs into the
  gateway's limit (30 requests a minute for an address). That makes copying the list
  slow, not impossible.
- The same answers for everyone, without signing in. An app says nothing about most
  of what it shows, and what it does ask goes in the body, which isn't logged.
- Suspended and shadowed accounts aren't told apart. An app leaves its own account
  out of it. Someone who asks about themselves finds out no more than by reading this
  relay signed out, where their posts are missing.
- An app keeps the last answers it got. One it can't read changes nothing.
- The kinds that stay readable for a suspended account stay so here as well.

**A reported post that only another relay has** can be taken down too: the reviewer's
app sends the event along (`event` in the resolve call). Its signature says whose it
is, and it has to be the one the report names (400 `EVENT_MISMATCH`). Its id is then
refused here and hidden in the apps. A copy this server holds always comes first.

### Take down and put back

A takedown deletes the event, refuses its id from then on (`relay.tombstones`) and
keeps a copy of the event. The files its author uploaded here with it are deleted
and refused for good, and removed music loses its audio, unless they are
[kept as evidence](#reports-about-a-child). Someone may be sending the
event again at that very moment: the relay and the backend take turns on one lock per
event (`event_lock_key` in `db/event_store.rs`), so the copy is either there for the
delete or refused. A moderator's delete works the same way.

Putting it back publishes that copy again. The relay takes it whatever has become
of its author since: muted, banned from the space, no longer in it, suspended. That
holds for this one id, for a minute after the restore (`put_back` in
`nostr/moderation_gate.rs`), and never past a deletion. Nobody is pushed about it a
second time.

### Reports about a child

`child_safety` is the one reason that can't wait:

- It comes first in the open queue, whenever it was sent.
- The push says "urgent report" and isn't replaced by the next ordinary one; the
  webhook says URGENT and has a limit of its own.
- A reporter's other open reports don't count against it
  (`REPORTS_MAX_OPEN_PER_REPORTER` applies to these by themselves).
- Someone who reported the same thing for another reason before raises that report.

**Its files are kept, not deleted**, when the post is taken down: also when only
another report of the same post gave this reason, or when the admin asks for it
(`keepFiles`). They stop being served and are refused if uploaded again, like any
file that is taken down, and move to `<BLOB_DIR>/held/<sha256>`, which nothing
serves, not even to an admin (`services/heldFiles.ts`, `app.held_files`).

`pnpm reports held` lists them with the account, the post, the report and the path.
Nothing deletes them by itself, not even the deletion of the account: what has to be
reported to whom, and for how long they have to be kept, is the law's to say where
the server is run. `pnpm reports held-drop <sha256>` deletes one and is recorded.

Only a takedown keeps anything. Files the author or a moderator deletes before that
are gone, and a suspension leaves them up to the author: take the post down first,
then suspend.

### Reports

This is the platform's queue. What happened in a space reaches its moderators as
well ([Reports in a space](#reports-in-a-space)).

Reports arrive two ways: through the apps (`POST /reports`), and as kind 1984
events that any Nostr client publishes to every relay it is connected to. The
second kind brings in other people's disputes about posts that were never here,
so a relay report stays in the queue only if there is something to decide:

- the reporter or the reported account uses this platform (a name, a device, a
  space, a setting saved by the app, a relay list naming this relay, or an earlier
  report through the app), or
- what is reported is stored here, or was removed here, or
- the reported account has posted something here that a person can look at. A
  profile, a follow list or another app's data don't count.

Anything else is stored closed as `foreign`. A report about an account that is
already suspended or shadowed, naming nothing that is still here, is stored closed
as `already_suspended`. Neither sends a push. Three things stay in the queue
whatever the account's state: a message, a voice room, and a shadowed account
someone reports from the apps, since they may have met it in a voice room. A report
from the apps is never `foreign`. When a lookup fails the report is kept.

`triage` on a report holds `{ origin, signals }`: why it was kept or closed.

For whoever judges it, `GET /admin/reports/:id` adds what this server knows:

- `target.presence`: `here`, `removed` (by an admin), `deleted` (by its author or
  a moderator) or `absent` (never seen here);
- `target.account` and `reporter`: whether they use the platform, since when, how
  many spaces and posts they have here, and the reporter's record;
- `target.space`: the space a report names, or the one the reported message was
  sent in, with who runs it, how many members it has and the voice room's label.
  Rows of the queue carry its name as `space`.

A space is reported by its id, and the account such a report names is always the
creator on record here, whoever the reporter's app named.

**What a report is about.** The account, the event id and the address in a
report are the reporter's word. Anyone can report somebody's spam and name a
rival as its author, or name one person's event and another's address. So when a
report comes in, this server's own record is asked what it is about, in this
order: the stored event with the reported id; the copy that was kept when that
event was taken down; an event stored at the reported address. The post found
that way is the answer: its author (`app.reports.author_pubkey`) and its own
address when it has one (`post_coordinate`). An address the report gives beside
an event that was found by its id is not looked at.

The answer is asked for once and kept (`post_checked_at`). What the relay holds
changes under a report: between a reviewer's look and their action the author
can delete the post, and anyone can publish somebody's event that has the
reported id. Neither moves a report to another account or another post.

Everything goes by what was kept:

- The account the queue and `GET /admin/reports/:id` show (`targetPubkey`, and
  with it the profile, the counts and whether it is suspended) is the post's
  author. `namedPubkey` says whom the reporter named, when that is somebody else.
- `suspend_pubkey`, `shadow_pubkey` and a dismissal with `all` act on that
  account, and the report is filed under it: `target` in the queue, the counts of
  earlier reports and what a suspension answers. A dismissal with `all` of a
  report that is about no account closes the others that are about none and name
  the same thing, never one that is about somebody's post.
- Only that post is shown as the reported one: an event with the reported id that
  is somebody else's, or that sits elsewhere, is not.
- `remove_event` and `remove_music` take down that post and nothing else, not
  another post of the same author either. When its author has deleted it they
  answer 404 `EVENT_NOT_FOUND`; one that was taken down before is answered as
  done. The other reports they answer are those of the events that were removed
  and those about the same address, not every report that carries the id or the
  address.

The reporter's word decides only where this server had no such post when the
report came in, and for a message: a wrap is signed by a key made for that one
message, whatever the report calls it. Such a report stays about the account it
names. A post that arrives later is not shown under it and cannot be removed
through it; a new report of that post is about its author.

Reports from before this was kept are asked, all that are open, the first time
the queue is listed or any report is opened or acted on.

`pnpm reports triage` lists the open reports today's rules would not keep;
`--apply` closes them.

### API and CLI

| Route | |
|---|---|
| `GET /admin/reports?status&target&cursor&limit`, `GET /admin/reports/:id` | the queue (`target`: only what is about one account and its posts), and one report |
| `POST /admin/reports/:id/resolve` | `{ action, note?, all?, keepFiles?, event? }`: `dismiss`, `escalate`, `remove_event`, `remove_music`, `suspend_pubkey`, `shadow_pubkey`. `all` closes the other open reports on the same target the same way. `keepFiles` and `event` go with a removal (above) |
| `GET /moderation/hidden?have`, `POST /moderation/hidden/check`, `GET /account/standing` | for the apps (above) |
| `GET /admin/suspensions?mode&cursor&limit`, `POST /admin/suspensions/:pubkey/lift` | who is suspended or shadowed now |
| `GET /admin/removals?cursor&limit`, `POST /admin/tombstones/:eventId/restore` | what is taken down now |
| `GET /admin/audit-log?action&target&actor&cursor&limit` | every action on record |

`pnpm reports …` runs the same functions (see `src/scripts/reports.ts`). A change
made there reaches the API within 30 s, when its suspension cache expires. While
the list can't be read the API goes by what it read last and asks again every few
seconds; only a backend that has never read it lets everyone through.

Platform entries are in the same table with `space_id` NULL: `report_dismiss`,
`report_escalate`, `report_remove_event`, `report_remove_music`,
`report_suspend_pubkey`, `report_shadow_pubkey`, `report_foreign`,
`report_already_suspended`, `suspension_lift`, `event_restore`, `held_file_drop`.

## What this can't do

- **Direct messages from outside a session.** The relay knows who sends a gift
  wrap only from the connection's sign-in. A suspended account can still send one
  over a connection it doesn't sign in on, or through other relays. Blocking is
  what protects the recipient.
- **Other relays.** Nothing here removes a post from a relay this server doesn't
  run. Apps that ask for [what is hidden](#what-apps-show-from-other-relays) leave
  it out; other Nostr apps go on showing it.
- **Public posts of someone muted.** A space's notes, media and music channels also
  show what its members post publicly, outside the space. A mute stops what is
  posted in the space, not that.
- **What someone already has.** A banned member keeps the messages their app
  stored. In an encrypted space, the key is changed when someone is removed
  ([E2EE_SPACES.md](./E2EE_SPACES.md)).

## Deploying a change here

The relay first, then the backend: the relay owns `relay.suspended_pubkeys` and
`relay.tombstones`, and refuses what the backend records.

The gateway and the proxy pass `/moderation/hidden`, `/moderation/hidden/check` and `/account/standing` on like
any other route. Held files stay in the backend's blob volume (`<BLOB_DIR>/held/`),
so they need no volume of their own, and are in every backup that includes it.
