# WordPress billing for Autochat

The companion plugin uses the existing ADHD Token Manager wallets and avatar session tables. It registers the Autochat routes after ADHD Token Manager. The original plugin continues to own the WooCommerce grant, the WordPress dashboard and the Avatar Live shortcode.

## Review and deployment order

1. Verify a restorable WordPress files-and-database backup and record the current Vercel deployment. Use an isolated restore to check existing wallets, the WooCommerce redirect and the actual table prefix.
2. Confirm the existing wallet, ledger and session schemas match the installed integration. Convert the three existing tables to InnoDB during the approved change window. On the audited site they were MyISAM. The companion deliberately returns HTTP 503 until all three tables are InnoDB. It does not create, clear or convert production tables on activation.

   With the actual validated prefix substituted, run these statements through the authorized database operator. Record each result and verify the row counts, keys and wallet totals afterward.

   ```sql
   ALTER TABLE <prefix>adhd_tokens ENGINE=InnoDB;
   ALTER TABLE <prefix>adhd_avatar_ledger ENGINE=InnoDB;
   ALTER TABLE <prefix>adhd_avatar_sessions ENGINE=InnoDB;
   ```

3. Configure a freshly generated shared secret in the protected WordPress configuration constant `ADHD_BILLING_API_BEARER` and as Vercel's server-side `BILLING_API_BEARER` for the matching environment. Keep it out of Git, logs and client-side variables. Configure `BILLING_API_BASE` to the paired WordPress site's `/wp-json/adhd/v1` namespace. Keep the LiveAvatar key separate.
4. Apply `token-manager-redact-logging.patch` to the audited ADHD Token Manager 1.4.0 file on the restored site. Review drift if the patch fails. It removes purchase-token values from new logs and order notes. Activate the companion on the restored site and verify its route overrides with the paired Autochat build. Deploy the WordPress and Vercel sides together after staging approval. Use existing WordPress and Vercel rollback points if cutover fails. Reconcile orders placed after the backup before restoring any live database.
5. In a fresh browser profile, use the approved 100% coupon with a new test account. Confirm WooCommerce grants the existing 30 minutes and reaches Avatar Live. Start Ann, verify audio/video, stop and reopen as Graham on the same remaining balance. Check a second tab, reconnect and a timed expiry. Confirm both named provider avatars and account credits in the actual LiveAvatar workspace before calling the integration ready.

## Accounting and failure behavior

- Purchase access is checked before requesting a LiveAvatar token. Provider duration is capped at the smaller of verified time remaining and 300 seconds.
- WordPress locks the existing wallet row while opening or updating a session. A session begins counting time on its first heartbeat after connection. An abandoned reservation can reopen after 330 seconds. A heartbeat gap contributes at most 60 seconds. Exact provider-side disconnect timing needs live acceptance.
- The related Vercel end route uses the provider session ID returned by WordPress after WordPress verifies the wallet and session. It asks LiveAvatar to stop that room and logs a service warning if cleanup fails.
- Service authentication and unavailable billing return a temporary-service message. An invalid purchase link, depleted wallet and open session have distinct results.
- WordPress still grants time through the existing WooCommerce integration. The old balance overwrite route returns HTTP 410. The legacy expire route returns the current wallet status.
