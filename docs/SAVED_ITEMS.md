# Saved items: the list and how to write it

"Save note" and "Save article" put an item on the person's saved list. The
list is NIP-51's bookmark list, so it is one list for every client the person
uses. This file is what a client needs to know to read and write it without
losing anything. Code: `client/src/features/saved/`.

## The event

One replaceable event per person, **kind 10003**. There are no kind 30003 sets:
"read later" is the articles of this list, not a second list.

- **Encrypted half**: `content` is a JSON array of tags, encrypted with NIP-44
  to the person's own key. `""` when it holds nothing. This app adds items here
  only.
- **Public half**: `tags`. Items another client put here are shown, marked as
  public, and stay where they are.

An item is one tag of two elements:

| Saved | Tag |
|---|---|
| An addressable event with a `d` tag (kinds 30000 to 39999), such as an article | `["a", "<kind>:<pubkey>:<d>"]` |
| Anything else | `["e", "<event id>"]` |

An article is saved by its address, so it stays saved when its author edits it.
`<d>` is free text and may contain colons. This app writes no relay hint and
no other element.

**Order.** The tags carry no dates. A new item goes to the **end** of the
encrypted half. Newest first is therefore the encrypted half read backwards,
then the public half read backwards.

**Size.** At most 400 items, and at most 60,000 bytes of JSON in the encrypted
half (NIP-44 ends at 65,535). A client that finds more than 400 may cut the list
down to the newest 400, so none should write more.

**Not on the list:**

- Anything from an end-to-end encrypted space, not even its id: the list lives
  on other relays than the space.
- Music. It has a library of its own (`docs/MUSIC_LIBRARY_SYNC.md`). Tracks and
  projects another client listed here are shown and can be removed.

## Writing it

Publishing replaces the whole event, so what a writer leaves out is erased, on
every device.

1. **Read right before writing**, from the person's own write relays and the
   app relay, and start from the newest copy. Look up their relay list first:
   one kept from last time may name relays they have left since.
2. **Unknown is not empty.** No answer, a decryption that failed, or content
   that is not an array of tags means that the list is unknown. Do not publish.
   Without a copy to start from, "there is no list yet" needs an answer from
   every relay it could be on.
3. **Keep what you do not understand** (hashtags, links, other tags, further
   elements of a tag), as it is and in its place.
4. **Removing** takes every tag that names the item out of both halves.
5. **Date it after the copy it replaces**: `created_at` is now, or that copy's
   plus one when the clock has not passed it. A copy dated more than 15 minutes
   ahead is not replaced.
6. **Send it only to relays that answered.** Another one may hold a copy the
   change was not made on.
7. **One change at a time.** The next one starts from what the last one left.
   If a newer copy turns up before the change is sent, start over on that one.

## What others can see

Relays see that the list exists, how long the encrypted half is and when it
changes, and they see the public half. They do not see what is in the encrypted
half. Opening the Saved tab looks the items up by id: this app asks the default
relays and the person's own, and the hosts of their spaces only for what those
do not have.
