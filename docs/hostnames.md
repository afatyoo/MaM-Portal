# Several hostnames on one MaM

One MaM can answer on several names, for example `mail.a.com` and `mail.b.com`, so that each customer or brand sees its own portal:

- **Certificate**: the web listener (443) and the mail proxy (993, 995, 465, and 587 after STARTTLS) pick the certificate for the name the client asks for (TLS SNI).
- **Branding**: the login page uses the host's branding profile: texts, colours, logo, favicon and background.
- **Allowed domains** (optional): only addresses in the listed domains may log in through that name, on the web and on the mail proxy.

Login routing does not change: MaM still picks the backend from the email domain (`[MaMKey_*] domains`). Pointing a second DNS name at MaM routes logins correctly even without a `[MaMHost_*]` section. The section only adds the certificate, the look and the domain limit.

## Adding a host from the admin page

Admin > Hostnames > **Add hostname** asks for:

- a name (used for the section `MaMHost_<name>` and the certificate file names);
- the hostnames;
- the branding profile;
- the allowed domains;
- optionally a certificate and key, pasted as PEM or loaded from a file.

Edit and delete work from the same table.

Before anything is saved, MaM checks the certificate and key:

- both parse (a key with a passphrase is not supported);
- the key belongs to the certificate;
- the certificate is valid today;
- it covers every hostname of the host.

If the names change and the certificate is kept, MaM checks the stored certificate against the new names.

Uploaded certificates are written to `certs/hosts/<name>.crt` and `.key` next to `config.ini`, the key with mode 600. The key is never sent back to the browser. Deleting a host, or ticking "Remove this certificate", deletes those files. Certificate files configured by hand elsewhere are left alone.

Changes apply right away: the web listener and the mail proxy pick up the new certificate on the next TLS handshake, and open connections are not dropped.

## Configuration

Hosts can also be written by hand. Add one section per host to `config.ini`:

```ini
[MaMHost_a]
hostnames       = mail.a.com, webmail.a.com
tls_cert_file   = /etc/mam-portal/certs/a.crt
tls_key_file    = /etc/mam-portal/certs/a.key
branding        = a
allowed_domains = a.com

[MaMHost_b]
hostnames       = *.b.com
tls_cert_file   = /etc/mam-portal/certs/b.crt
tls_key_file    = /etc/mam-portal/certs/b.key
branding        = b
allowed_domains = b.com
```

| Key | Meaning |
|---|---|
| `hostnames` | Comma-separated names. `*.b.com` matches one label (`mail.b.com`, not `b.com` or `x.mail.b.com`). An exact name wins over a wildcard. |
| `tls_cert_file`, `tls_key_file` | PEM certificate (with its chain) and key for these names. Leave both empty to use the default certificate. |
| `branding` | Branding profile name (`a-z`, `0-9`, `_`, `-`). Empty means the default look. |
| `allowed_domains` | Comma-separated email domains. Empty means any domain. |

The section name must not contain dots: the ini parser reads `[host.a.com]` as nested keys, so use names like `MaMHost_a`.

Names that match no section, and clients that send no SNI, get the default certificate from `[WEB]` / `[MAIL]` and the default branding.

Certificates set by hand are read when the service starts, so restart `mam-portal` after editing `config.ini` or renewing a file in place. Saving the host again on the admin page also reloads them. A certificate file that cannot be read is logged at start (`[hosts] MaMHost_a: certificate not loaded`), and that host falls back to the default certificate. Admin > Hostnames shows the error.

## Branding profiles

Admin > Branding has a profile picker once at least one host names a profile. Each profile is stored in `data/branding-profiles/<name>/` and starts from the default look. A profile's images are only served on its own hostnames; the admin page previews them through an admin-only route.

## Allowed domains

When `allowed_domains` is set:

- **Web login**: an address from another domain gets `403` and "Akun dengan domain ini tidak bisa login lewat alamat ini." The attempt is logged with reason `host_domain_not_allowed`.
- **Mail proxy**: the login is refused like a wrong password, logged with the same reason, and counted in the failed-login limits. The name comes from SNI, so a client that sends no SNI (or connects by IP address) is not limited.

## Admin page

Admin > Hostnames lists each host: names, certificate file, days until expiry, the names in the certificate, branding profile and allowed domains. It also shows the default certificate.

## Certificates

Each host can use its own Let's Encrypt certificate:

```bash
certbot certonly --standalone -d mail.a.com -d webmail.a.com
```

Point `tls_cert_file` at `fullchain.pem` and `tls_key_file` at `privkey.pem`, make them readable by the service user, and restart MaM after each renewal (for example from a certbot deploy hook). Alternatively, upload the renewed files on the admin page.
