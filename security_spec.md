# DARK CHAT Firestore Security Spec

## Data Invariants
1. Users can only create and modify their own `/users/{uid}` profile and `/users/{uid}/private/info` PII document; they cannot self-assign `isVerified` or `isBanned`.
2. Private PII (`email`, `blockedUserIds`, `privacySettings`) is strictly isolated in `/users/{uid}/private/info` and readable/writable only by the owner or verified admin.
3. Access to `/conversations/{convId}/messages/{messageId}` requires active membership in `/conversations/{convId}/members/{uid}`.
4. Document IDs must match `^[a-zA-Z0-9_-]+$` and be `<= 128` characters.
5. Every string field is strictly bounded in length; every array field is strictly bounded (`memberIds <= 100`, `conversationIds <= 100`, `blockedUserIds <= 200`, `participantIds <= 50`).
6. Terminal states (`support_tickets.status` in `['resolved', 'dismissed']`, `call_sessions.state` in `['declined', 'ended', 'missed']`, `friend_requests.status` / `message_requests.status` in `['accepted', 'declined']`) cannot be mutated after completion except by an admin.
7. Timestamps (`createdAt`, `updatedAt`) are enforced against `request.time`.
8. All `allow list` rules evaluate `resource.data` or bound parent path wildcards to prevent unauthorized collection scraping.

## Dirty Dozen Adversarial Payloads (must return PERMISSION_DENIED)
1. **Self-Verify Escalation**: Create `/users/{uid}` with `{ isVerified: true }`.
2. **Self-Ban Bypass**: Update `/users/{uid}` with `{ isBanned: false }` as non-admin.
3. **PII Snooping**: `get /users/{otherUid}/private/info` as non-owner non-admin.
4. **Spoofed Admin Email**: Read `/support_tickets` with token email matching admin email but `email_verified: false`.
5. **Shadow Ghost Field**: Update `/posts/{id}` adding `{ pinned: true, injected: 1 }`.
6. **Message Injection**: Create `/conversations/{convId}/messages/{msgId}` when not in `/conversations/{convId}/members/{uid}`.
7. **Sender Spoofing**: Create `/conversations/{convId}/messages/{msgId}` with `senderId: otherUid`.
8. **ID Poisoning**: Create `/posts/{'a'.repeat(500)}` exceeding 128-char ID limit.
9. **Value Poisoning**: Update `/posts/{id}` with `caption: 'x'.repeat(5000)`.
10. **Forged Timestamp**: Create `/statuses/{id}` with `createdAt` set to a past client timestamp.
11. **Terminal State Reopen**: Update a `resolved` support ticket back to `open` as non-admin.
12. **Blanket List Scrape**: Query `/notifications` without `where('userId', '==', auth.uid)`.
