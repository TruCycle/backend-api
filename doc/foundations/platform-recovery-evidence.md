# Platform inventory and recovery evidence — 5 December 2026

**Owner:** Ade. **State:** read-only inventory verified; recovery closure pending.
This record supports DEP-292 and DEP-293 under Completion Plan v4. It does not
authorise a restore, deployment, rotation, service deletion or repository archival.

## Verified Railway inventory

Source: connected Railway `list_projects`, `list_services`, `describe_environment`,
`describe_service`, `environment_status` and `list_service_backups`, 5 December 2026.
Project `fearless-creation` (`142ec89b-e617-4914-88e1-be117fdada80`) is in
`macaddy's Projects`. That workspace name does not prove organisation ownership,
member roles, billing ownership or MFA; O1 remains open.

| Environment | Service | Git source / branch or image | Observed runtime |
|---|---|---|---|
| production | Trucycle Main App | TruCycle/web-frontend / main | Online, 1 running replica |
| production | Backend API | TruCycle/backend-api / main | Online, 1 running replica |
| production | blog | TruCycle/blog / master | Online, 1 running replica |
| production | trucycle-sustainable | macaddy2/trucycle-sustainable / main | Online, 1 running replica |
| production | Trucycle Staging | TruCycle/web-frontend / stage | Offline, no active deployment |
| staging | backend-api | TruCycle/backend-api / staging/release-3 | Online, 1 running replica |
| staging | Postgres | postgis/postgis:18-3.6 | Online, 1 running replica |

Both environments report no staged/applying work and no recent failures in the
status tool's default eight-hour window. This is a provider snapshot, not application
acceptance, Release 3 approval or an uptime guarantee. Main deployment IDs are
frontend `df5c8b9d-8246-4992-a65a-cec9d4e2e998`, API
`2ef4e804-79be-49f7-bd79-50dbd5a1e8e0`; staging API is
`ba0a33c2-ad77-4565-b752-54daec3a392d`.

The current connector lists TruCycle/web-frontend and TruCycle/backend-api. A blog
repository search returned no visible result despite Railway naming TruCycle/blog.
Record repository access as unverified; do not infer that it is missing or deleted.
The executor push remains separately blocked by the previously reported macaddy2
403. Repository metadata is not evidence that executor push access was repaired.

## Recovery gap

The staging Postgres volume is 5,000 MB, mounted at `/var/lib/postgresql/data`, in
`europe-west4-drams3a`. The backup API returns **zero volume backups and no backup
schedules** for service `033475a8-b4ff-4e10-9137-54953c3d46bd`, volume instance
`fd7eca12-1ce3-468f-9b56-c94967091308`.

DEP-293's 7 November record describes a successful logical staging restore drill
and a dump retained on the staging volume. That historical evidence is useful, but
a dump on the same volume does not establish recovery after loss of that volume.
The current API result says nothing about external logical backups or production
Supabase backups. Their existence, retention and restore usability remain unverified.

Variable **names only** were inspected. Both API services have DB, JWT, Resend and
Cloudinary variable names; production also has Vision and Climatiq names. Presence
does not establish valid values, distinct credentials, rotation, safe mail routing,
staging Cloudinary isolation or `TYPEORM_SYNC=false`. No values were retrieved.

## Ade's gated recovery drill

1. **Approve scope first.** Record an isolated recovery target, provider/account,
   cost approval, access list, maintenance constraints, RPO and RTO. Do not restore
   over production or the active Release 3 staging database. Do not create a new
   Supabase project just because the older S02 plan proposes one: staging now has
   a Railway Postgres service.
2. **Verify source and backup privately.** Ade confirms the exact database identity,
   server and client versions, extension schemas/versions, migration ledger and
   backup timestamp. Verify an encrypted off-volume copy, checksum, retention,
   access controls and a tested decryption path. Keep credentials and row contents
   out of evidence. Production data needs an explicitly authorised protected target;
   use synthetic staging data for this rehearsal.
3. **Check target before any write.** Independently verify source and destination
   provider/project/service/database identities. Refuse an unset, ambiguous,
   production or active staging destination. The old S02 Supabase pooler-user guard
   is provider-specific and is not a validated guard for this Railway database.
   Prepare and review commands for the actual target before running them.
4. **Restore in isolation.** Restore the verified backup with compatible PostgreSQL
   and PostGIS tools into the approved disposable target. Do not reuse production
   mail/media/analytics keys. Keep outbound email, uploads, analytics and scheduled
   side effects disabled. Capture start/end times, exit status and sanitised errors.
5. **Prove usability.** Compare schema, extensions, migration ledger, table counts
   and approved synthetic fingerprints with the recorded source snapshot. Run the
   approved application smoke paths against the recovery target using designated
   QA accounts. Record measured recovery time and backup age against agreed RTO/RPO.
   A successful SQL import alone does not pass this gate.
6. **Prove media separately.** Ade verifies Cloudinary ownership, staging isolation,
   retention/export and a supported restore path for a synthetic image and its
   database reference. Verify retrieval after recovery; do not delete production
   assets to simulate loss. Database recovery does not prove media recovery.
7. **Record decision.** Independent reviewer and Ade accept the results or record
   failures with owners and due dates. Retention changes, dump deletion and recovery
   resource cleanup need the applicable final approval. Old staging retirement and
   personal repository archival remain separate explicit-permission steps.

## Closure record to fill after the drill

| Evidence | Required record | Current state |
|---|---|---|
| O1 ownership | provider owner, named maintainer roles, MFA, billing and recovery access | Unverified |
| Off-volume copy | protected location reference, timestamp, checksum, retention and access review | Unverified |
| Restore | source/target identities, tool versions, ledger/count comparisons, elapsed time | Historical staging drill only; new off-volume drill not run |
| Media | isolated synthetic asset recovery and reference retrieval | Not run |
| RPO/RTO | agreed targets and measured results | Not recorded here |
| Decision | dated reviewer/Ade approval, or explicit deferral with owner and due date | Pending |

Do not mark DEP-292 or DEP-293 complete from this inventory. Account-console,
credential isolation, production recovery, media and approval evidence remain open.
