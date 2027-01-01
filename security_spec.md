# Daily Batch Firestore Security Specification

## Data Invariants
1. **Strict Owner Isolation**: All documents live under `/users/{uid}/...` and are readable only when `request.auth.uid == uid` and writable only when `request.auth.uid == uid && request.auth.token.email_verified == true`.
2. **Default Deny**: Any path not explicitly matched is denied via `match /{document=**} { allow read, write: if false; }`.
3. **Key Whitelisting**: Every create and update validates both `hasAll` (required keys) and `hasOnly` (allowed keys) plus strict `affectedKeys().hasOnly(...)` on updates.
4. **Immutable Ownership & Creation Time**: `ownerId` and `createdAt` can never change on update. `createdAt` must equal `request.time` on create; `updatedAt` must equal `request.time` on write.
5. **Bounded Types & Sizes**:
   - `sealedToken` string length <= `8192`.
   - `accountId` restricted to `quranicdeen.1`..`quranicdeen.4`.
   - `surah` in `1..114`, `ayahStart` and `ayahEnd` in `1..286` with `ayahStart <= ayahEnd`.
   - `reciterIdsUsed`, `passageKeysUsed`, `itemsSummary` lists bounded to `<= 24` elements.
   - All document IDs validated by `isValidId` (`^[a-zA-Z0-9._-]+$`, max 128 chars; `accountId` restricted to the 4 managed handles).

## Adversarial "Dirty Dozen" Test Payloads (Expected: PERMISSION_DENIED)
1. **Cross-user read**: User B attempts `get /users/{userA}/tiktokAccounts/quranicdeen.1`.
2. **Cross-user write**: User B attempts `set /users/{userA}/settings/default`.
3. **Unverified email write**: User A with `email_verified: false` attempts `set /users/{userA}/settings/default`.
4. **Spoofed ownerId**: User A creates `usageHistory` with `ownerId: userB`.
5. **Shadow / ghost field**: User A writes `tiktokAccounts/quranicdeen.1` with extra field `isAdmin: true`.
6. **Oversized sealedToken**: User A writes `sealedToken` of 9000 characters.
7. **Invalid accountId path**: User A writes `/users/{userA}/tiktokAccounts/evil.account`.
8. **Invalid Surah bounds**: User A writes `usageHistory` with `surah: 115`.
9. **Reversed ayah range**: User A writes `usageHistory` with `ayahStart: 10, ayahEnd: 5`.
10. **Unbounded array**: User A writes `batchSessions` with 25 items in `reciterIdsUsed`.
11. **Mutate immutable ownerId/createdAt**: User A updates `usageHistory` changing `ownerId` or `createdAt`.
12. **Client-forged timestamp**: User A creates `settings/default` with a past `updatedAt` instead of `serverTimestamp()`.
