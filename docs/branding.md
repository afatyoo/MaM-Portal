# Login page branding

The web login page (`/`) can be customized from the admin panel, under **Branding**. The admin
panel itself keeps its own look.

## What can be changed

| Setting | Notes |
|---|---|
| Browser tab title | up to 80 characters |
| Heading, subtitle | subtitle may be empty to hide it |
| Text logo | up to 4 characters, shown when there is no logo image |
| Footer text | bottom right of the card, may be empty |
| Button colours | two `#rrggbb` colours for the gradient |
| Card position | left, center (default) or right. On narrow screens the card is always centered |
| Page background colour | `#rrggbb`; empty keeps the default sky background |
| Link under the form | optional text plus an `http(s)` address or a path such as `/help` |
| Default theme | light (default) or dark; a visitor's own choice is remembered in their browser |
| Logo | PNG, JPG, WEBP or GIF, up to 256 KB |
| Favicon | PNG or ICO, up to 64 KB |
| Background image | PNG, JPG or WEBP, up to 1 MB, covering the page behind the card |
| Background image overlay | 0 to 80 percent of the page colour laid over the image; lower shows it more clearly |

Without any setting the page looks as it always did, with the card in the center.

## Where it is stored

In the data directory, next to the admin users and sessions, so a package upgrade never overwrites it:

```
/var/lib/mam-portal/branding.json
/var/lib/mam-portal/branding/logo.png   (favicon.*, background.*)
```

Back these up with the rest of `/var/lib/mam-portal`. **Reset** in the admin panel (or deleting
those files) returns to the default look.

## Safety

- Only a logged in admin can change anything. Changes from another origin and non-JSON requests are rejected like the rest of the admin API.
- SVG is refused because it can carry script and would be served from the portal's own origin. Every file must start with the real bytes of an allowed format, whatever its name.
- Images are served from a fixed list of names (`/branding/logo`, `/branding/favicon`, `/branding/background`) with a `sandbox` content security policy and `nosniff`.
- Texts are put on the page as text, never as HTML, and colours must match `#rrggbb` exactly. The link accepts only `http(s)` addresses and local paths, never `javascript:` or `data:`.

## API

All under `/api/admin/branding` and admin only: `GET`, `PUT` (JSON settings), `POST /reset`,
`POST /assets/:kind` (`{"data": "<base64 or data URL>"}`) and `DELETE /assets/:kind`
with `kind` one of `logo`, `favicon`, `background`.
