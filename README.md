# md-editor

A single-purpose markdown editor for one person, three devices. Opens one `.md`
file at a time. Markdown syntax stays visible and editable while the text
renders styled — deleting an asterisk unbolds the word. No toolbar.

## Running it

Requires Node (installed here via nvm).

```bash
npm install
npm run dev        # dev server on http://localhost:5173
npm run build      # type-check + production build into dist/
npm test           # opening, saving, renaming and conflicts
```

`dist/` is fully static — any web server can host it.

## How storage works

The app picks its storage path by **capability detection**, overridable per
device via **⚙ Settings → Storage** (Automatic / Local files / Nextcloud —
needed on Android, where newer Chromium also exposes the desktop file API, so
set the phone to *Nextcloud*):

- **Desktop (Chromium/Vivaldi):** the File System Access API is available, so
  Open/New use the native file picker and autosave writes back to the file in
  place. No server involved, no configuration.
- **Android:** no persistent writable file handles in the browser, so the app
  talks WebDAV to a Nextcloud instance. Configure it in Settings (the
  Nextcloud section only appears on devices that use this path).

Autosave fires ~2.5 s after typing stops and on tab blur/hide. A local draft
copy is kept in localStorage as a crash safety net; if the app opens a file and
finds a newer local draft, it offers to recover it. A save that fails is tried
again by itself, waiting longer each time, and right away when the connection
comes back.

If the file was changed somewhere else since it was opened (another device, a
sync client), nothing is overwritten. Autosave stops and a panel offers to keep
both versions, use the other one, or overwrite it. "Decide later" leaves
autosave off; tap the message in the status bar to choose.

Files that aren't UTF-8 open as Windows-1252 or UTF-16, the status bar says so,
and they're saved as UTF-8. Windows line endings and byte-order marks are kept.

Because autosave commits accidents just as fast as intentional edits, the
status bar has an **Undo** button (greyed out when there is nothing to undo) —
the phone has no Ctrl+Z. It undoes step by step, marks the file dirty and lets
autosave write the restored text back. The undo history is per file: opening
another file starts a fresh one, so undo can never pull text across files.

## Renaming

Tap the file name in the status bar (or press `F2`) to rename the open file.
Rename here rather than in Nextcloud or Explorer: the editor keeps saving to
the name it opened, so a rename behind its back just gets the old name
recreated by the next autosave. Autosave is held while a rename is under way,
and an unsaved local draft moves with the file.

- **Nextcloud:** a panel asks for the new name (`.md` is added if there is no
  extension). The file is renamed on the server with a WebDAV `MOVE` sent with
  `Overwrite: F`, so a name that is already taken is refused rather than
  replaced. The file keeps its ETag across the move, so an edit from another
  device is still caught on the next save.
- **Local files:** the Save dialog opens in the file's folder; the text is
  written to the new name, checked, and the old file deleted. Not the
  browser's `move()`: that silently replaces an existing file of the new
  name, and a file opened from the picker gives no way to check first. The
  Save dialog asks before replacing.

## Pointing the phone at Nextcloud

1. In Nextcloud: **Personal settings → Security → Devices & sessions → Create
   new app password**. (Never use the real account password.)
2. In the editor on the phone: **⚙ Settings → Nextcloud**:
   - **Server URL** — leave **blank** if the PWA is served from the same origin
     as Nextcloud (recommended, see below). Otherwise the full base URL,
     e.g. `https://cloud.example.com`.
   - **Username** — the Nextcloud login name.
   - **App password** — the generated app password.
   - **Folder** — folder inside the Nextcloud files to read/write, e.g. `Notes`.

### The CORS catch (why same-origin is required)

Nextcloud's WebDAV endpoint does not send CORS headers, so a browser will
refuse cross-origin requests to it. The fix is to serve this app from the
**same origin** as Nextcloud. Leave the Server URL field blank.

### Reference deployment (Tailscale + Caddy, no open ports)

One HTTPS origin, `https://<host>.<your-tailnet>.ts.net`, reachable from any
device on the tailnet:

- **Tailscale Serve** terminates HTTPS (valid cert, no open ports):

  ```bash
  tailscale serve --bg 8080                                  # / → Nextcloud
  tailscale serve --bg --set-path=/editor http://127.0.0.1:8090
  ```

- **Caddy container** serves `dist/` on `127.0.0.1:8090`:

  ```bash
  docker run -d --name md-editor-static --restart unless-stopped \
    -p 127.0.0.1:8090:80 -v /path/to/md-editor/dist:/usr/share/caddy:ro \
    caddy:alpine
  ```

  A `dist/editor → .` symlink (recreated by `npm run build`) lets it answer
  under the `/editor` path prefix.

- Nextcloud needs the tailnet hostname in `trusted_domains`, plus
  `trusted_proxies` / `overwriteprotocol https` scoped to proxied requests
  via `overwritecondaddr` (all settable with `occ config:system:set`).

To deploy a new version: `npm run build` — Caddy picks up the files
immediately. To inspect or undo the routing: `tailscale serve status` /
`tailscale serve reset`.

The dev server (`npm run dev`, at `http://localhost:5173/editor/`) proxies
`/remote.php` to `http://localhost:8080`, so the same-origin setup works in
development too.

## Security note (deliberate trade-off)

The Nextcloud app password lives in plaintext localStorage and goes over HTTP
Basic auth. Because the app shares Nextcloud's origin (the CORS requirement),
any XSS in Nextcloud could read it. Accepted deliberately: it's a revocable
app password, on a tailnet, on a personal server. Don't "fix" it by moving
cross-origin — that reintroduces the CORS problem this design exists to avoid.

## Installing as an app

Visit the hosted URL in Vivaldi:

- **Android (Vivaldi):** V menu → *Add to home screen* → *Install*.
- **Desktop:** works as a normal tab; installation is optional.

## Settings

All settings are stored per device (localStorage), by design — 14 pt on a
phone is a paragraph per screen, so the phone defaults to 12 pt.

| Setting | Default |
|---|---|
| Font size | 14 pt desktop / 12 pt mobile |
| Line height | 1.15 |
| First-line indent | 1.27 cm |
| Column width | 16 cm |
| Paragraph spacing | 0.5 em |

Typography is deliberately manuscript-like: Times, first-line indents, the
column centred on wide screens. Blank separator lines render at the
paragraph-spacing height — half a line by default — because fully collapsing
them made it impossible to tell whether a paragraph was actually broken.
Dark theme only, square corners, one brass accent.

## Keyboard

| Key | Action |
|---|---|
| `Ctrl+Z` / `Ctrl+Shift+Z` | Undo / redo (or the status-bar **Undo** button) |
| `Ctrl+O` | Open file |
| `F2` | Rename the open file (or tap its name in the status bar) |
| `Ctrl+S` | Save now (autosave usually beats you to it) |
| `Ctrl+F` | Find / replace |
| `Ctrl+,` | Settings |
