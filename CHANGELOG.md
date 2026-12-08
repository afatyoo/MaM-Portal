# Changelog

All notable changes to **MaM Portal** will be documented in this file.

This project adheres to [Semantic Versioning](https://semver.org/).

---

## [Unreleased]

### Added

- **Several hostnames on one MaM** (#43). Each `[MaMHost_*]` section in `config.ini` lists hostnames (wildcards like `*.a.com` are allowed) and can add:
  - its own TLS certificate, picked by SNI on the web listener and on the mail proxy (993, 995, 465, and 587 after STARTTLS);
  - its own login-page branding profile;
  - an `allowed_domains` list, enforced on the web login and on mail logins.

  Names without a section keep the default certificate and branding.
- Admin > Hostnames lists each host's names, certificate expiry, branding profile and allowed domains. Admin > Branding has a profile picker.
- Admin > Hostnames can add, edit and delete hosts. A certificate and key can be pasted or uploaded as PEM. MaM checks that the key matches, the certificate is valid today and it covers the hostnames, then stores the key with mode 600 and applies the certificate without a restart.
- `docs/hostnames.md`.
- The web login's one-time code step also accepts backup codes: Zimbra NE scratch codes and Carbonio static codes. MaM rewrites what the user typed into the exact form each backend compares (Zimbra: upper case; Carbonio: lower case `xxxx-xxxx-xxxx-xxxx`), so case, spaces and dashes don't matter. Wrong backup codes count in the same per-login limit and rate limiter as wrong one-time codes. (#42)

## [v1.7.0] — 2026-12-03

### Security

- Zimbra accounts with two-factor authentication could log in to webmail through MaM with the password alone. For those accounts Zimbra answers a correct password with a temporary token meant only for the code step, and MaM took that token as a successful login and handed off with preauth. MaM now treats `twoFactorAuthRequired` as a pending login, asks for the one-time code on the login page and verifies it with Zimbra before the handoff.

### Added

- Web login for Carbonio Enterprise accounts that require two-factor authentication. When the backend answers `2FA required`, MaM checks the password through Carbonio Auth and the login page asks for the one-time code before handing off to webmail. Users with several authenticators pick one. A pending login lives 5 minutes, works only in the browser that started it and allows 5 wrong codes; wrong codes count in the login rate limiter (#37).

---

## [v1.6.0] — 2026-12-03

### Changed

- New default look for the web login page: a light sky background, a centered card with a sign-in icon, filled inputs with icons, a show-password button and a dark sign-in button. The default theme is now light and the default texts are "Sign in to webmail" and "Use your email address and password to continue."
- The API status badge is gone from the login page.
- An empty email or password is pointed out in a small bubble under the field instead of the browser's own message.

## [v1.5.0] — 2026-11-30

### Added

- Branding: choose the login card position (left, center or right), a page background colour, how strongly the background image is dimmed, and an optional link under the form.

## [v1.4.0] — 2026-11-28

### Added

- Branding page in the admin panel to customize the web login page: tab title, heading, subtitle, text logo, footer, button colours, default theme, and logo, favicon and background images. Stored in the data directory, so upgrades keep it. SVG is refused. See `docs/branding.md`.

### Fixed

- Failed TLS handshakes on the mail ports are logged with a timestamp and the client IP, and are rate limited (5 lines per address and 100 in total per minute, with one summary line of what was dropped), so they can no longer rotate login history out of the log (#29).

## [v1.3.0] — 2026-11-28

### Added

- SMTP submission with STARTTLS (587) in the mail proxy, off unless `submission_port` is set.
  The connection to the backend stays on its SMTPS port.

## [v1.2.2] — 2026-11-27

### Security

- Admin API rejects cross-origin and form-encoded state changes.
- The login log clips long fields, rotates at 10 MB (3 old files) and is read from the end.
- Admin sessions are regenerated at login and end when the account is deleted.
- Webmail handoff links work only in the browser that logged in.
- `/api/servers` now requires an admin session.
- SOAP requests time out; TLS agents are reused.
- A placeholder `session_secret` is replaced by a generated one.
- Package scripts no longer follow links in service-writable directories;
  `deploy/install.sh` verifies the Node tarball checksum.

---

## [v1.2.1] — 2026-11-27

Security release.

**Upgrade note:** new installs serve the web portal on `127.0.0.1` only. Existing
configs are not changed.

### Security

- Webmail and admin logins are rate limited per IP and per IP + account (`429`).
- No more built-in admin password: the first admin is created only when there is none,
  with `DEFAULT_ADMIN_PASS` or a random password in `data/initial-admin-password`.
  A deleted admin is no longer recreated.
- New `[WEB] bind_host` and `trust_proxy`. The sample config serves the web on
  `127.0.0.1`; the server warns when plain HTTP is reachable from the network.
- Mail login limits count in-flight attempts and are per IP and per IP + account,
  with a looser per-account ceiling (`auth_fail_per_user_global`).
- New `prelogin_max_sec`: absolute deadline for unauthenticated mail connections.
- Runtime dependencies updated (`express`, `undici`, `qs`).

---

## [v1.2.0] — 2026-11-26

Install MaM Portal from a Debian package.

### Added

- Debian package (`packaging/build-deb.sh`): systemd service, config in
  `/etc/mam-portal`, data in `/var/lib/mam-portal`, random first admin password.

---

## [v1.1.0] — 2026-11-26

One hostname for every mail protocol. MaM now proxies IMAPS, POP3S and SMTPS by
login, so users keep a single name in their mail client while the portal still
routes each account to the right Carbonio/Zimbra backend. Tested end to end on a
dedicated host in front of Carbonio CE 4.5.14 and Zimbra 10.1.21, including the
real client IP reaching the backend over IMAP, POP3 and SMTP.

### Added

- **Mail proxy** (`mail/`) for IMAPS 993, POP3S 995 and SMTPS 465, enabled from the
  `[MAIL]` section of `config.ini`. It serves the greeting and the pre-login commands
  itself, routes by the same `MaMKey_*` domain map as the web login, logs in to the
  chosen backend over verified TLS, then splices the two connections.
- The real client IP is forwarded to the backend: `ID ("X-ORIGINATING-IP" ...)` for
  IMAP, `XOIP` for POP3, `XCLIENT` for SMTP, so audit logs and brute-force protection
  see the user instead of the proxy.
- Mail proxy routing cache: remembers which backend accepted an address, so a domain
  that lives on two servers no longer pays the failed attempt on every login. Stored as
  JSON (`data/mail-route-cache.json`, mode 0600, atomic write), with a TTL, an entry cap,
  and a stale entry that is replaced after the next successful login.
- Admin UI page `/admin/mail`: listener state, open connections, uptime, active limits,
  and cache statistics with a "clear cache" action. Backed by
  `GET /api/admin/mail/status` and `DELETE /api/admin/mail/cache`.
- `[MAIL]` settings: `idle_timeout_sec`, `backend_timeout_sec`, `handshake_timeout_sec`,
  `fail_limiter_max_keys`, `route_cache_enabled`, `route_cache_file`,
  `route_cache_ttl_days`, `route_cache_max_entries`.
- Deployment packaging for a dedicated host: `deploy/install.sh` (system user,
  `/opt/mam-portal`, dependencies, `config.ini` bootstrap, systemd unit),
  `deploy/mam-portal.service` (`CAP_NET_BIND_SERVICE`, `ProtectSystem=strict`,
  `LimitNOFILE=65535`), `Dockerfile`, `deploy/docker-compose.yml` with host networking,
  and `deploy/README.md` as the runbook.
- `deploy/selfsigned.sh` (hostname plus every local IP as SANs) and `deploy/localca.sh`
  (a CA with a server certificate signed by it, for clients that refuse a self-signed
  certificate as a trust anchor).

### Security

- A connection can send at most 200 pre-login commands, and commands that fail to parse
  now count as bad. Before this, a client could hold a pre-login slot forever because
  every command reset the pre-login timeout.
- TLS handshake timeout and a `maxConnections` backstop on each listener, because the
  connection limiter only starts after the handshake completes.
- IMAP tags must be printable ASCII; the configured `hostname` is stripped of control
  bytes so it cannot break a greeting or the `EHLO` sent to a backend.
- The failed-login maps are capped (`fail_limiter_max_keys`) so a spray of random
  addresses or usernames cannot grow memory without bound.
- The route cache file is written atomically, stored 0600, and read with `O_NOFOLLOW`
  plus a size cap, so a planted symlink or a corrupt file is not followed.
- `tlsClientError` is logged and counted per listener, so a client that rejects the
  certificate no longer fails invisibly.
- The password is never logged or stored, and pre-login buffer, literal and line limits
  are enforced for all three protocols.

### Changed

- Routing tries the cached server first when a domain maps to more than one backend;
  only domains on several servers are cached.

### Documentation

- `docs/mail-proxy.md`: architecture, the mailboxd ports (7993/7995) needed for the real
  client IP, the FQDN requirement for SOAP login, the Zimbra firewalld rule, preauth, and
  the lab results.
- `README.adoc`, `config.sample.ini` and `deploy/README.md` document the mail proxy and
  the deployment steps.

---

## [v1.0.0] — First Stable Release

### Overview

This is the first official release of **MaM (Multi Access Mail) Portal**, a lightweight authentication portal for Zimbra / Carbonio environments.

MaM Portal allows users to authenticate using their mailbox credentials, route logins based on domain configuration, and redirect users directly into webmail using Preauth. It also includes an Admin Dashboard for managing servers, domain mappings, and portal administrators.

---

### Main Features

#### User Portal
- Login using email address or username and password
- Automatic domain-based routing to the correct Zimbra / Carbonio server
- Webmail redirect using Preauth
- Support for multiple servers with fallback order

#### Admin Dashboard
- Add, edit, and delete Zimbra / Carbonio servers
- Configure domain mappings per server
- Test SOAP authentication connectivity
- Manage admin users
- Session-based admin authentication

#### Security and Operations
- Passwords stored securely using bcrypt hashes
- Configuration stored in `config.ini`
- Optional HTTPS support for the portal
- Optional custom CA file support for internal certificates
- Login attempt logging
- File-based admin session storage

---

### Included in This Release

- Initial MaM Portal backend implementation
- User login flow with SOAP authentication
- Preauth-based redirect to webmail
- Multi-server and domain-based routing support
- Admin Dashboard for server and admin management
- Support for Zimbra and Carbonio compatible environments
- Configuration template via `config.sample.ini`
- Startup helper script for bootstrap and process management
- Updated README documentation for setup, configuration, and operations

---

### Startup and Deployment

This release includes a helper script to simplify deployment and daily operations.

Supported helper commands:

```bash
./start.sh
./start.sh start
./start.sh stop
./start.sh restart
./start.sh status
./start.sh bootstrap
./start.sh help
```

The startup flow supports:

- Automatic environment preparation
- Dependency installation
- Project build
- Admin account creation
- Background or foreground application start

---

### Default Admin Account

During initial bootstrap, the helper script creates a default admin account:

| Field | Value |
|-------|-------|
| Username | `admin` |
| Password | `admin` |

> ⚠️ It is **strongly recommended** to change this immediately after deployment.

---

### Configuration Notes

Before running in production, make sure to configure the following in `config.ini`:

- Portal ports and HTTPS settings
- Session secret
- Zimbra / Carbonio server definitions
- Domain mappings
- Preauth key
- SOAP and Preauth paths

---

### Recommended Production Notes

- Place the application behind a reverse proxy such as **Nginx** or **Caddy**
- Use a strong admin session secret
- Do **not** commit sensitive runtime files:
  - `config.ini`
  - `data/`
  - `certs/`
  - `logs/`
  - `app.pid`
  - `.bootstrap.done`

---

### Compatibility

This release is intended for environments using:

- Zimbra
- Carbonio
- Compatible SOAP authentication endpoints
- Compatible Preauth redirect endpoints

---

### Documentation

Please refer to the project [README](./README.adoc) for:

- Installation steps
- Configuration examples
- Admin setup
- Bootstrap and runtime commands
- Troubleshooting guidance

---

[v1.0.0]: https://github.com/afatyoo/MaM-Portal/releases/tag/v1.0.0
