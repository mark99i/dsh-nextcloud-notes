# Nextcloud notes

Five model tools that work with a Nextcloud Notes account over the Notes
app API, plus a per-session availability switch.

## What it does

- **`notes_list`** — every note's id, title (with category), etag, and
  last-modified time (content omitted; capped at 500 notes with a
  truncation flag); `category` filters one category ("" for the root).
- **`notes_read`** — one note's line-numbered Markdown content, title,
  etag, and modified time, by numeric id, with optional `offset`/`limit`
  line ranges (default 2000 lines; notes_search reports matching line
  numbers).
- **`notes_write`** — create a note (no id: title + content; a duplicate
  title in the same category is refused with the existing note's id) or
  update one (id + the etag from a previous `notes_read` of it; an
  optional title renames — refused when another note holds that title in
  the target category — and an optional category moves the note; the same
  title may repeat across categories). An update passes either the full new
  content or `replaceLines` (`"5"` or `"5-7"`, the 1-based lines
  reported by `notes_read`/`notes_search`) to replace just that line or
  block. A stale etag fails with HTTP 412 and a conflict message, so a
  parallel change is never overwritten silently.
- **`notes_search`** — case-insensitive substring search over titles and
  content (filtered plugin-side: the server's `?query=` filter is not
  honored by every Notes build); returns a compact table of ids, titles,
  and the line numbers where the query occurs (up to 20 lines per note,
  50 notes), resolved with `notes_read`.
- **`notes_remove`** — delete one note by id, after asking the user for
  confirmation through the stock pre-execute ask gate.

All notes are Markdown. Note ids are the Nextcloud Notes app's stable
numeric ids, not file names.

## The per-session switch

A "Notes" switch in the model/reasoning menu (next to the Agent Teams
switch) and a `/notes` session command (`on`, `off`, `toggle`, or empty
for status) control whether the five tools are offered to the model in
that session. The default comes from `defaultEnabled` (false by
default): notes start hidden in every chat, and only the user can enable
them — the model cannot re-enable them itself. While off, the tool
declarations leave the session's LLM request and stop consuming prompt
tokens; existing history is untouched.

While the account is unconfigured (an empty `baseUrl`, `username`, or
`password`), the switch stays off and locked — it cannot be turned on,
`/notes on` refuses with setup guidance, and every session's tools stay
hidden. Filling the config unlocks the switch.

An explicit choice is pinned to the receiving chat: the `/notes`
invocation is durably recorded by the stock command executor as a
`command/run` event in the session's log, and the plugin derives the
selection from that log. The pin survives host restarts, session resume,
and compaction; a forked chat starts unpinned. Optional transition
notices to the model (`notices`, default off) are delivered on off→on
and on→off transitions only; a tools-changed reminder plugin covers
tool-set changes generically.

## Settings

- `baseUrl` — Nextcloud base URL; the Notes app API is expected under
  `/index.php/apps/notes/api/v1` (requires the Notes app on the server).
- `username` — the notes account's login.
- `password` — the account's app password. Resolve it from the host
  environment with a Loader expression in `cordis.patch.yml`, for
  example `password: !!js "process.env.NOTES_PASSWORD"`, so the secret
  never sits in a profile file.
- `defaultEnabled` (default `false`) — whether sessions without an
  explicit pin see the tools; only the user can enable notes for a chat.
- `notices` (default `false`) — deliver a short English context notice to
  the model when a session's availability flips, including that only the
  user can re-enable the tools.
