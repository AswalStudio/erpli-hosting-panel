# Erpli Hosting Panel

Upload a client's website as a ZIP, give it a domain, and it's live with SSL. Runs as one app in Coolify.

## Coolify setup (one time)
1. New resource → this repo → Build Pack: **Docker Compose**.
2. Domain for service `panel`: `https://panel.erpli.com:3000`
3. Environment variables: `ADMIN_USER`, `ADMIN_PASSWORD`, `SESSION_SECRET` (long random text), optional `SERVER_IP` (lets the Domains page check DNS).
   After the first login you can change the password under **Account**; that new password then replaces `ADMIN_PASSWORD`.
4. Deploy.

DNS: `A *` and `A panel` → server IP. Client domains: `A` record → server IP.

## How it works
- ZIP is extracted server-side (hidden files kept), every file is counted and size-checked before the site goes live. If anything is missing, nothing changes.
- The previous upload is kept for one-click undo.
- The panel writes Traefik routes into `/data/coolify/proxy/dynamic`, so Coolify's proxy serves each domain with Let's Encrypt SSL.
