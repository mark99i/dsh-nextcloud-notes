# dsh-nextcloud-notes

Nextcloud Notes tools for DeepSeek Harness (DSH): five model tools over
the [Nextcloud Notes app API](https://github.com/nextcloud/notes), plus a
per-session availability switch in the model menu and a `/notes`
command.

- `notes_list` — id, title (with category), etag, and modified time of
  every note; `category` filters one category ("" for the root).
- `notes_read` — one note's line-numbered Markdown content and etag, by
  id, with optional `offset`/`limit` line ranges (notes_search reports
  matching line numbers).
- `notes_write` — create a note (creation fails on a duplicate title in
  the same category), or update one with the etag from a previous
  `notes_read` (a stale etag fails with a conflict instead of overwriting
  a parallel change; a rename to a taken title is refused); either the
  full new content, or `replaceLines: "5"` / `"5-7"` to replace just
  those lines; optional `title` renames and `category` moves the note
  (categories are the account folders; a title may repeat across them).
- `notes_search` — client-side substring search over titles and content
  (the server query filter proved unreliable); returns ids, titles, and
  the line numbers where the query occurs.
- `notes_remove` — delete a note after asking the user for
  confirmation.

A "Notes" switch next to the Agent Teams switch in the model/reasoning
menu (and the `/notes on|off|toggle` command) controls whether the tools
are offered to the model in that session. Notes start hidden in every
chat (`defaultEnabled: false`): only the user can enable them, with the
switch or the command — the model cannot re-enable them itself. While
off, the tool declarations leave the LLM request and stop consuming
prompt tokens. An explicit choice is pinned to the chat and survives
host restarts, session resume, and compaction — it is derived from the
session log, not from a separate store. Requires the Nextcloud **Notes**
app on the server.

While the account is unconfigured, the switch stays off and locked — it
cannot be turned on until the config is filled.

## Install

Install as a local directory bundle (DSH **Plugins → Add plugin**, or
`plugin_manager install_bundle` with this directory). The bundle ships
unconfigured; set the account in a higher patch layer, for example the
profile's `cordis.patch.yml`:

```yaml
- id: nextcloud-notes
  name: 'dsh-nextcloud-notes'
  config:
    baseUrl: 'https://nextcloud.example.org'
    username: 'notes-user'
    defaultEnabled: false
    password: !!js "process.env.NOTES_PASSWORD"
```

The password resolves from the host process environment at mount time
through the Loader `!!js` expression, so the secret never sits in a
profile file — set `NOTES_PASSWORD` where the DSH host starts and
restart it after changing the variable.

Use a Nextcloud **app password** (Settings → Security → Devices &
sessions), not the login password.

## Notes app API compatibility

Tested against Nextcloud with the Notes app: `GET /notes` (with
`exclude=content` and `query=`), `GET/PUT/DELETE /notes/{id}` with
`If-Match` etag conflict detection (HTTP 412), and `POST /notes`. The
plugin maps 401/403 (credentials), 404 (missing note or missing Notes
app), and 412 (conflict) to explicit, actionable error text.

## License

MIT
