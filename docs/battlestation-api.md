# BattleStation attendance API

This opt-in, read-only endpoint lets BattleStation match students by their Google subject and display current shop presence.
It reuses the existing Staff Lambda, HTTP API and table. It does not change Puncher's screens, Google sign-in, kiosk
authorization, scans, attendance writes, midnight cleanup, credits, Stats integration or activity events. No new table,
Lambda, schedule, token value or other cloud resource is created by this change.

## Review and enable separately

The route is disabled by default. Merging this code does not enable the integration. After reviewing the API and tests:

1. The AWS owner creates a dedicated random token containing at least 32 random bytes, encoded as base64url. Store it in
   SSM SecureString at `/puncher/battlestation-api-token` in `us-east-2`, using the default SSM encryption key. Do not paste
   the token into a chat, source file, URL, browser, CDK context or command arguments.
2. Securely configure the matching value in BattleStation's own secret parameter. BattleStation receives no Puncher table
   permission. Google and kiosk credentials are not valid service credentials.
3. Enable the Puncher CDK context `battlestationTokenParameter` with the **parameter name**
   `/puncher/battlestation-api-token`, review the resulting route and scoped SSM/KMS grants, then deploy through the
   normal approved process. No new paid service is added, but calls use the existing API/Lambda/DynamoDB/SSM billing.
4. Verify unauthorized, inactive, checked-out and expired cases with synthetic accounts before configuring BattleStation
   to consume the endpoint. Never use production records in tests or PR attachments.

Remove that context setting and deploy to disable the external route. The handler caches the service token for at most
60 seconds; coordinate rotation of both applications with that window. It never caches student snapshots.

## Request and response

`GET /api/integrations/battlestation/v1/snapshot`

Send `Authorization: Bearer <dedicated service token>` and `Accept: application/json`. The token is checked before any
student reads, using constant-time comparison of fixed-size hashes. There is no browser CORS support. CloudFront's
existing API behavior disables caching; every endpoint response also uses `Cache-Control: private, no-store`.

Synthetic example:

```json
{
  "schemaVersion": 1,
  "source": "puncher",
  "asOf": "2026-12-11T23:00:00.000Z",
  "validUntil": "2026-12-11T23:00:15.000Z",
  "students": [
    {
      "googleSubject": "synthetic-1",
      "displayName": "Example Student",
      "active": true
    },
    {
      "googleSubject": "synthetic-2",
      "displayName": "Inactive Student",
      "active": false
    }
  ],
  "presentGoogleSubjects": ["synthetic-1"]
}
```

The API paginates the existing USERS index for discovery and re-reads canonical USER metadata with strong consistency.
The directory includes all discovered STUDENT records, including disabled students; mentors and admins are excluded.
As with the existing member directory, newly created members can take a short time to appear in the eventually consistent
index. Deleted and role-changed records are checked against canonical metadata. Display names containing an email use
the neutral label `Student`; names never act as identity keys.

For active students it reads CURRENT and its SHOP session, checking identity, session pointer, status, checkout,
forfeit and both cutoffs. It performs no scans, writes, cleanup or rate-record updates. Snapshots expire within 15 seconds
and no later than the earliest returned visit's cutoff, rechecked after reads. It returns no email, barcode, cookies,
tokens, session history, hours, raw rows or audit data.

All pages must succeed. Discovery is bounded to 2,000 members and 100 pages; the response is bounded to 500 students and
256,000 UTF-8 bytes. Malformed or duplicate identities, read failures, repeated cursors, limits or the three-second request
deadline produce a generic 503, never a partial success. Missing/incorrect tokens return 401; non-GET requests return 405.

The existing PR validation runs the endpoint and infrastructure tests alongside the unchanged attendance tests.
Deployment, token provisioning and production acceptance remain separate owner actions.
