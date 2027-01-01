# SeedHost Premium: billing verification and deployment

This is an operator checklist, not a release or deployment authorization. Follow `AGENTS.md`. Test with Stripe's **sandbox**, then schedule production separately. Never use a live key, card, installed desktop profile, real server world, or production database for QA.

| Monthly add-on | Price before tax | Included |
| --- | ---: | --- |
| Agentic Server Engineer Standard | $2.50 | $1.50 maximum monthly DeepSeek spend |
| Agentic Server Engineer Pro | $5.00 | $3.00 maximum monthly DeepSeek spend |
| Cloud Sync 15 GB | $2.50 | 15 GiB shared by solo backups and group worlds |
| Cloud Sync 50 GB | $5.00 | 50 GiB shared by solo backups and group worlds |

Select at most one tier per category. Prices are USD, monthly, `tax_behavior=exclusive`, `txcd_10103001`. Verify the product classification and applicable registrations in Stripe before launch. Automatic Tax calculates tax; a zero tax result alone does not establish that configuration is correct.

## Part A — Stripe sandbox

1. In the correct sandbox, open **Settings → Tax**, configure the business origin and review any test registrations. Obtain a sandbox restricted key (`rk_test_`, Stripe's recommended least-privilege option) or secret key under **Developers → API keys**. Do not put it in chat, a screenshot, a command argument, source control or a desktop package. Use an access-restricted checkout and keep `.premium.test.env` private. The CLI checks that the sandbox's Tax settings are active before creating resources.
2. From the repo root in PowerShell, with Node 24 or later and the desktop dependencies installed, build and run the setup helper. If a local masked setup window already produced `.premium.test.env`, **skip the bootstrap**. Do not overwrite that file. The key is passed only through the setup process environment, not command history.

```powershell
npm run build
if ($LASTEXITCODE) { throw 'Build failed' }
$secure = Read-Host 'Stripe sandbox secret' -AsSecureString
try {
  $env:STRIPE_SECRET_KEY = [Net.NetworkCredential]::new('', $secure).Password
  if ($env:STRIPE_SECRET_KEY -notmatch '^(sk|rk)_test_') { throw 'Use a sandbox secret or restricted key' }
  npm run setup:stripe -- --write-env .premium.test.env
  if ($LASTEXITCODE) { throw 'Stripe setup failed' }
} finally {
  Remove-Item Env:STRIPE_SECRET_KEY -ErrorAction SilentlyContinue
  $secure.Dispose()
}
```

Confirm all four products and monthly prices, plus the named portal configuration in the same sandbox. Repeated setup reuses matching resources; use a new output file and preserve the existing endpoint signing secret. The CLI cannot retrieve a previously issued signing secret from Stripe. Do not mix test and live IDs.

3. To verify webhook delivery as well as polling, run `stripe login` then `stripe listen --forward-to http://127.0.0.1:47650/v1/webhooks/stripe` in a **private** terminal. The listener displays its own signing secret. Put that value only in the `STRIPE_WEBHOOK_SECRET` field of the test env file and restart the API. A blank secret disables webhook processing, not polling. Do not enable `SEEDHOST_PREMIUM_DEV_MOCK` for this test. Use a clean shell: existing environment variables take precedence over `--env-file`.
4. Start the local API. Use a dedicated test account with the pinned public directory only when approved. For entirely local authentication use a disposable directory configuration instead. Keep its identity and data separate from the public service.

```powershell
$testRoot = Join-Path $env:TEMP ('seedhost-premium-test-' + [guid]::NewGuid().ToString('N'))
node dist/src/premium/cli.js --root $testRoot --env-file .premium.test.env `
  --host 127.0.0.1 --port 47650 --public-url http://127.0.0.1:47650 `
  --account-config apps/desktop/public-account-service.json
```

Require `stripeMode: test`, `devMock: false`, `automaticTax: true`. In a second PowerShell window at the repo root:

```powershell
Invoke-RestMethod http://127.0.0.1:47650/v1/health
$profileRoot = Join-Path $env:TEMP ('seedhost-desktop-test-' + [guid]::NewGuid().ToString('N'))
$env:SEEDHOST_PREMIUM_URL = 'http://127.0.0.1:47650'
$env:SEEDHOST_TEST_LOOPBACK = '1'
.\node_modules\.bin\electron.cmd dist/apps/desktop/main.js "--profile-root=$profileRoot"
```

5. Sign in to the disposable SeedHost account and confirm that Premium shows the same username. Verify the test service URL before proceeding. Start Standard, confirm the browser says **test mode**, then use [Stripe's test payment details](https://docs.stripe.com/testing) in Checkout. Confirm no paid access before payment. Confirm the success page and automatic desktop unlock; sandbox returns intentionally avoid `seedhost://` so the installed app cannot capture a test return. Production uses `seedhost://premium/return` plus polling. The desktop polls for three minutes.
6. Change to Pro + 15 GB ($7.50), then back to Standard ($2.50). Check the **same** subscription ID in Stripe: `always_invoice` + `error_if_incomplete` on upgrade, `create_prorations` on downgrade. Remove both tiers, confirm scheduled cancellation and access through period end, then Resume. Check the portal's invoice and card-update actions. Test a failed payment, repeated and delayed webhook deliveries; none should issue a duplicate subscription or change the wrong account. Confirm the old Checkout expires before a different plan is opened.
7. Verify a Cloud Sync upload and restore using a disposable world. For a cross-PC restore use the same passphrase on both machines. Keep the profile key safe; the server cannot recover it. Stop the local processes and remove sandbox secrets when no longer needed. Do not push credentials, publish, or migrate sandbox data to production.

## Part B — Production, only after separate approval

### Prepare without changing the public listener

* Target `https://premium.seedhost.org`. Check authoritative DNS and any existing A/AAAA records. For the shared IPv4 design, the A record must point at the accounts host. Do not publish AAAA unless the proxy also listens there. Obtain and validate a certificate for **Premium only** using DNS validation or another non-conflicting method. Plan automatic renewals and test a graceful proxy reload.
* `accounts.seedhost.org:443` is a **raw TCP service with pinned TLS**, not HTTP. A second DNS name does not make port 443 available. Do not start the Caddy or nginx examples on this address. They are alternatives for a separate host/free listener, not an extra layer in the shared setup. A second IP on the same box still requires addressing any wildcard bind.
* Build with the locked dependencies and Node 24. Stage the verified `dist/src`, `package.json`, `package-lock.json`, `apps/desktop/public-account-service.json` and `npm ci --omit=dev --ignore-scripts` runtime dependencies under `/opt/seedhost-premium` (root-owned, service-readable). Check `/usr/local/bin/node` and the installed account CLI options. Never copy an accounts identity, database, or client profile. Use a dedicated unprivileged `seedhost-premium` system user and group. Keep `/var/lib/seedhost-premium` owned by it, mode 0700, and `/etc/seedhost-premium` root-only. Back up Premium SQLite separately using SQLite's backup API.
* In Stripe live mode, confirm the intended account and how tax is handled. The production account uses **Stripe Managed Payments**: Checkout sells through Link ("Sold through Link"), which is the merchant of record, so Stripe calculates, collects and remits sales tax/VAT, sends receipts from Link, handles payment support and disputes, and may refund eligible charges within 60 days on its own. Customer statements read `LINK.COM*`. SeedHost needs no tax registrations of its own for these sales (owner decision, 1.1.0). Without Managed Payments, configure Stripe Tax registrations before collecting anything. `STRIPE_AUTOMATIC_TAX=true` stays on either way. Supply the live key through a protected server-side secret mechanism. From a trusted operator checkout, after approval:

```bash
umask 077
node tools/setup-stripe-products.mjs --live --configure-portal \
  --webhook-url https://premium.seedhost.org/v1/webhooks/stripe \
  --write-env /etc/seedhost-premium/stripe.live.env
```

Merge those fields privately with `packaging/premium/.env.example` into `/etc/seedhost-premium/premium.env` (root:root 0600). Fill all four price IDs, portal configuration and signing secret, DeepSeek `deepseek-flash` credentials, and **private** R2 bucket access scoped to that bucket. Use the HTTPS account endpoint, region `auto`. Do not rely on local disk for live subscriptions. Do not put keys in the Electron app. Keep the API on `127.0.0.1:47650`, with public URL `https://premium.seedhost.org`. Never use a placeholder webhook secret. Verify each resource in Stripe after setup.
* Install `packaging/premium/seedhost-premium.service` mode 0644, verify with `systemd-analyze verify`, reload the service manager, start Premium, and check `curl -fsS http://127.0.0.1:47650/v1/health`. Require `ok: true`, `devMock: false`, `stripeConfigured: true`. This is only a liveness check, not proof of provider access. Verify unsigned webhook requests are rejected. Keep enough disk space for concurrent encrypted staging files (up to two 2 GiB uploads). Monitor memory, free space, failed transfers, webhook retries, and provider errors.

### Shared 443 cutover — impacts current account connections

1. Obtain explicit approval for a maintenance window. Keep recovery access and capture the current effective accounts unit, drop-ins, public fingerprint, endpoint, and a consistent backup. Do not replace the directory binary, key, root or database. Test the exact candidate first on isolated loopback ports with a throwaway directory and TLS certificate.
2. `packaging/premium/haproxy-shared.cfg` routes only the Premium SNI to a TLS terminator on `127.0.0.1:8443`, then to the API. All other names and no-SNI clients pass through unchanged to the pinned directory using PROXY v1. Set up the restricted certificate bundle at `/etc/haproxy/certs/premium.seedhost.org.pem`. Validate with `haproxy -c -f <candidate>` and verify all internal ports are free. Do not start a distribution's default proxy on public ports.
3. Preserve all existing startup guards, especially the fingerprint precheck. In a separate reversible accounts override, change **only** the listener/advertise flags to `--host 127.0.0.1 --port 47641 --advertise accounts.seedhost.org --advertise-port 443 --proxy-protocol-from 127.0.0.1`. Verify those flags exist on the installed build. Do not trust PROXY headers on a public interface. Restart the directory once, then start the validated HAProxy listener on 443. Never run two directory writers.
4. Immediately verify the original pinned fingerprint, no-SNI and named account clients, an authenticated disposable account, and rendezvous from outside. Verify Premium TLS and `/v1/health` externally, a signed webhook and replay, account login, object round-trip and provider limits. The service should not receive a real payment without explicit authorization. Check the actual paid-through timestamp and portal configuration. Do not enable distribution or release until approved.
5. **Rollback:** if the public directory probes fail, stop the new shared listener, remove only the new accounts override, restore the original effective listener and reload/restart the same directory against its **current** data. Recheck the public fingerprint and service. Never roll back a live database to a stale copy. If only Premium fails, maintain directory passthrough, withdraw Premium traffic, and keep billing events retriable while repairing it. Reconcile any existing Stripe subscriptions; withdrawing DNS does not cancel them.

### Operating notes

Stripe events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.updated`, `charge.dispute.closed`. A full refund or a lost dispute ends Premium at once; an open dispute pauses it. Re-running `tools/setup-stripe-products.mjs` updates reused products' names, descriptions and tax code. A completed but unpaid session does not grant access. If a Stripe creation response is uncertain, retry the original selection and reconcile against Stripe before clearing any stale attempt.

AI usage reserves peak uncached prompt and reply cost before a call. A lost provider response can still be billable; reconcile outstanding holds with the provider rather than clearing them blindly. Recheck [DeepSeek pricing](https://api-docs.deepseek.com/quick_start/pricing) on each release. Refresh the Chinese public-holiday exclusions in `src/premium/deepseek.ts` annually; the current list covers 2026 and 2027.

### Back up and restore service records

With object storage configured, the worker writes encrypted archives under `backups/server-data/`. Without object
storage, set `SEEDHOST_BACKUP_DIR` to a **separate disk**, outside the data tree. Check backup logs and the age of
`latest.json`. The default is one check every ten minutes and up to 48 different archives, not 48 guaranteed intervals.
A failed verification does not replace the last good archive. Investigate before that recovery point gets stale.

- Keep `SEEDHOST_CLOUD_VAULT_KEY` and, if set, the separate `SEEDHOST_BACKUP_KEY` in secure offline recovery storage.
  They are **not** in the archive. The archive key defaults to the vault key. Group keys require the original vault.
- Keep an independent backup of the object store, including `objects/` on disk. New archives include the verified
  world bytes referenced by the captured records. Older points may be records only. The **512 MiB** uncompressed
  limit includes payloads; exceeding it preserves the previous point, not the new changes. A 15 GB or 50 GB
  subscription is not a guarantee that a complete operator archive will fit. Plan a separate coordinated backup.
- Stop the old service and retain the old data, including SQLite journals. Restore to a vacant data directory, never
  over live data. In an isolated drill, **do not start the restored service**. For recovery the directory must return
  to its original absolute location; groups do not follow a relocated registry automatically.

```sh
node dist/src/premium/cli.js --root /path/to/empty-data --env-file /secure/service.env --restore-data-backup
node dist/src/premium/cli.js --root /path/to/empty-data --env-file /secure/service.env --verify-restored-worlds
```

Restore checks the Premium database, captured identities, membership, ledger and required group manifests before
publishing. The offline file check must also pass. Exit 2 means records were restored but some world data was missing
or damaged. A successful file check cannot prove nobody has played since. Keep `review-restored-groups.txt` in place
until the last host, outstanding transfers, newer releases and queued deletions have been reconciled. Never copy
`cloud-upload-origin` into a restored root. Never start two copies of one group home. See the full
[service recovery procedure](service-recovery.md), including S3 reconciliation. Recovery does not change Stripe.

### Rolling out the desktop and service

Publishing the desktop does **not** update the service. Back up the existing service and keys, rehearse on a disposable
copy, then schedule any production change separately. New database fields and tables track the stable Engineer account,
AI holds, per-world cleanup and private automatic-backup series. A previous service cannot enforce these rules. Do not
point an older writer at upgraded data, especially a version 2 group catalog. Preserve the complete pre-upgrade point.

Older services can still provide basic backups. The desktop does not invent storage splits or enable automatic cleanup
without service support. Without a stable account identifier, chat stays in the current login rather than attaching
saved messages by username. Local chat files live on the desktop and are not part of a service backup. See the
[desktop guide](premium.md) and [group-home procedure](cloud-groups.md).

### Unconfirmed Engineer usage

The monthly allowance resets on the first day of each **UTC calendar month**. Completed requests debit measured usage, not the maximum reservation. A definitive rejection releases the hold. A lost response, missing usage or server error may still cost money: the app shows that amount as pending, separate from spent. Renaming an account does not reset its balance.

Stop the service and back up its data before reconciling. Run these commands with an explicit existing data root; no provider credentials are needed. Listing shows only request IDs, UTC months, reserved micro-dollars and creation times (Unix milliseconds). A `legacy-` entry represents the **entire previous monthly hold** for one account, not one call.

```sh
node dist/src/premium/cli.js --root /path/to/data --list-ai-holds
node dist/src/premium/cli.js --root /path/to/data --service-stopped --settle-ai-hold "$HOLD_ID" --confirmed-micro-usd "$VERIFIED_AMOUNT"
```

`--service-stopped` is your confirmation, not a command to stop the service. Match the reference and time against the provider's records. Use only a verified whole-number cost (USD 1 = 1,000,000 micro-dollars), `0` only for a confirmed non-billable request. **Leave the hold intact if uncertain.** Re-list before restarting; a settled ID cannot be used twice.
