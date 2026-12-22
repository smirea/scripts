# email-save Cloudflare Worker

Stores mail sent to `email-save@stf.lol`, `spam@stf.lol`, and `chat@stf.lol` in one R2 bucket and one D1 database. An indexed `inbox` field selects each address's mail independently of original or forwarded recipients. Deduplication keys and R2 object IDs are scoped by inbox; existing `email-save` IDs are preserved.

`email-save@stf.lol` accepts approved senders only:

- `steven.mirea@gmail.com`
- `me@stefanmirea.com`

`spam@stf.lol` accepts mail from any sender. `chat@stf.lol` accepts messages up to 256 KiB from `chat@stf.lol` and Cloudflare with a passing DMARC result. All inboxes require the same read token for API access.

The Worker stores the raw `.eml`, headers, parsed text/html bodies, and attachments in R2. D1 stores query metadata and thread hints.

## SpeakEasy channels

With [subaddressing](https://developers.cloudflare.com/email-service/configuration/email-routing-addresses/#subaddressing)
enabled on `stf.lol`, route both `chat@stf.lol` and `speakeasy@stf.lol` to this Worker.
Send to `speakeasy+<channel-name>@stf.lol` or `chat+<channel-name>@stf.lol`.
[SpeakEasy](https://speakeasy.stf.lol) checks the sender’s memberships. If several
workspaces match, it posts nothing and returns the explicit addresses for the
reply. Either alias accepts a workspace slug, as in `speakeasy+acme+updates@stf.lol`.
Tagged mail stays out of this archive.

The envelope sender must match the single From mailbox. Cloudflare's first
Authentication-Results field must report a DMARC pass. If the domain has no policy
(`dmarc=none`), require both a DKIM pass for the exact From domain and an SPF pass
for the envelope mailbox. Gmail automatic forwarding (`<member>+caf_=<target>@<domain>`
with a Cloudflare SPF pass for that envelope mailbox) and DMARC-authenticated
`forwarding-noreply@google.com` confirmation notices are also routed under the
forwarding member's account while preserving the original `From` sender. SpeakEasy
checks that the sender is a member's account email in the destination workspace and
rejects direct messages. Each email can carry up to ten files and total 8 MiB
including MIME encoding.

Deploy the `chat` Worker with its `ChannelEmail` entrypoint before deploying this
Worker. The `CHAT` service binding is private. If delivery fails, the Worker replies
with the reason when safe and uses an SMTP rejection otherwise. The bare `chat@`
inbox still receives authenticated notices independently.

## Thread Tracking

Forwarded Gmail messages do not expose Gmail's internal thread ID over SMTP. This Worker tracks the best available hints:

- `References` or `In-Reply-To` headers when present
- forwarded-message headers parsed from Gmail's forwarded body block
- normalized subject fallback, with `Re:`, `Fwd:`, and `Fw:` stripped

The resulting `thread_key` is queryable with `/emails?threadKey=...`.

## One-Time Cloudflare Setup

R2 must be enabled in the Cloudflare dashboard before bucket creation works:

1. Go to **Storage & databases > R2 > Overview**.
2. Complete the R2 checkout/subscription flow.
3. Keep the bucket on Standard storage to stay inside the free tier.

Then run:

```sh
cd cloudflare-workers/email-save
wrangler r2 bucket create email-save-archive
bun run migrate:remote
wrangler secret put READ_TOKEN
wrangler deploy
wrangler email routing enable stf.lol
wrangler email routing rules create stf.lol \
  --name email-save \
  --match-type literal \
  --match-field to \
  --match-value email-save@stf.lol \
  --action-type worker \
  --action-value email-save
wrangler email routing rules create stf.lol \
  --name spam \
  --match-type literal \
  --match-field to \
  --match-value spam@stf.lol \
  --action-type worker \
  --action-value email-save
wrangler email routing rules create stf.lol \
  --name chat \
  --match-type literal \
  --match-field to \
  --match-value chat@stf.lol \
  --action-type worker \
  --action-value email-save
wrangler email routing rules create stf.lol \
  --name speakeasy \
  --match-type literal \
  --match-field to \
  --match-value speakeasy@stf.lol \
  --action-type worker \
  --action-value email-save
```

`wrangler email routing enable stf.lol` replaces the current MX records for the domain with Cloudflare Email Routing records.

## GitHub Actions Setup

The deploy workflow requires these repository secrets:

- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_API_TOKEN`

The API token should have permissions for Workers deploys, D1 migrations, and the R2 bucket binding.

The workflow is manual-only until R2 and `CLOUDFLARE_API_TOKEN` are configured. After that, add a `push` trigger if deploy-on-merge is desired.

## Query API

All endpoints require:

```text
Authorization: Bearer <READ_TOKEN>
```

All endpoints accept `?inbox=email-save` (the default), `?inbox=spam`, or `?inbox=chat`. This also applies to reading metadata, bodies, raw emails, and headers; IDs are looked up only in the selected inbox.

The CLI uses the same Worker URL and token for all inboxes:

```sh
email-inbox
email-inbox list -i spam
email-inbox read -i chat
email-inbox -i 1 read 0
email-inbox --inbox 0 read 2
EMAIL_INBOX=spam email-inbox read
EMAIL_INBOX=spam email-inbox read <id>
EMAIL_INBOX=spam email-inbox list --inbox email-save
email-inbox raw <id> -i spam -o message.eml
```

With no command, the CLI prints totals and the latest email date/time for all inboxes, followed by help. Inbox names and zero-based indexes both work with `--inbox` and `EMAIL_INBOX`: `0` is `email-save`, `1` is `spam`, and `2` is `chat`. `read` accepts an email id or a zero-based index in the selected inbox, ordered newest first like the unfiltered `list` table. Index `0` is the latest email and is the default when omitted. Indexes shift when new emails arrive; ids remain stable. `read --format=text|html|json` defaults to text. Missing or blank text bodies fall back to readable HTML converted to text with links preserved; missing or blank HTML bodies fall back to text. `--no-fallback` prints only the selected body. JSON returns metadata, attachments, and both original bodies without conversion. `list --format=text|json` defaults to a text table. `GET /stats?inbox=spam` returns `total_emails` and `last_email_at` (`null` for an empty inbox); totals include all saved emails, independent of the list limit. `GET /emails` accepts a non-negative integer `offset` (default `0`) alongside `limit`.

List recent emails:

```sh
curl -H "Authorization: Bearer $READ_TOKEN" \
  "https://email-save.<workers-subdomain>.workers.dev/emails"
```

List a thread:

```sh
curl -H "Authorization: Bearer $READ_TOKEN" \
  "https://email-save.<workers-subdomain>.workers.dev/emails?threadKey=<thread_key>"
```

Get metadata plus parsed bodies:

```sh
curl -H "Authorization: Bearer $READ_TOKEN" \
  "https://email-save.<workers-subdomain>.workers.dev/emails/<id>?include=text,html"
```

Download the raw email:

```sh
curl -H "Authorization: Bearer $READ_TOKEN" \
  "https://email-save.<workers-subdomain>.workers.dev/emails/<id>/raw"
```
