# Kudos feature specification

**Status:** Approved requirements; shared implementation present and awaiting OIDC provider configuration  
**Scope:** Shared Node.js/Express and SQLite application with provider-configurable OIDC

## 1. Purpose

Kudos lets teammates recognize one another with short appreciation messages. The dashboard provides a public team feed of recent kudos. Administrators can moderate inappropriate entries in the shared implementation.

## 2. User stories and requirements

### 2.1 Give kudos

As a user, I want to select another registered colleague and send them a short message of appreciation so that I can recognize their contribution.

Acceptance criteria:

- The user can select a recipient from the colleague list.
- The colleague list must exclude the currently signed-in user.
- The system must validate on the server that the recipient is registered and is a different user from the sender.
- Self-directed kudos submissions must be rejected.
- A message is required, is trimmed before submission, and is limited to 240 characters.
- A user cannot submit kudos without selecting a recipient and entering a non-blank message.
- A successful submission is shown at the top of the feed.

### 2.2 View the public feed

As a user, I want to see recently submitted kudos on the dashboard so that team recognition is visible.

Acceptance criteria:

- The feed is ordered newest first.
- The dashboard supports viewing all entries and filtering to the last week.
- Hidden kudos are excluded from the public feed in the shared implementation.
- Dashboard counts reflect entries visible in the public feed.

### 2.3 Moderate kudos

As an administrator, I want to hide or delete inappropriate kudos so that the public recognition feed remains respectful and professional.

Acceptance criteria:

- Only authorized administrators can access moderation actions.
- An administrator can hide an inappropriate kudos entry.
- An administrator can permanently delete an inappropriate kudos entry.
- Hidden kudos do not appear in the public feed or public-feed counts.
- Normal users cannot hide or delete kudos. Authorization is enforced by the server, not only by hiding controls in the user interface.

## 3. Implementation status and boundary

The original browser-local demo has been replaced by the shared web application:

- The frontend requests its signed-in user, colleague list, feed, and moderation data from the server. It no longer stores kudos in browser `localStorage`.
- The Node.js/Express backend stores registered OIDC users, kudos, and sessions in SQLite.
- A user is registered in the local user directory after their first successful OIDC sign-in. The recipient list excludes the signed-in user.
- OIDC sign-in uses authorization code flow with PKCE. The administrator role is mapped from a configured claim and value in the verified ID token.
- Public feed queries filter `is_visible = TRUE`; moderation endpoints enforce administrator authorization on the server.

The OIDC integration is provider-configurable, but no real provider details or credentials are included in this repository. The shared app cannot complete sign-in until deployment settings are supplied and the provider is configured with the callback URL. The administrator claim mapping must match a claim actually included in the provider's verified ID token. The live provider integration and its deployment configuration have not been verified here.

The earlier browser-local demo data is not imported into SQLite. Browser-local storage is not a shared feed or a production persistence or authorization mechanism.

## 4. Shared implementation

### 4.1 Data model

The `users` table maps authenticated OIDC subjects to locally registered application users; its identifiers are referenced by the Kudos table. Administrator authorization comes from a trusted server-side identity/role claim and is not inferred from a client-supplied field.

Illustrative SQL schema for the approved model (the current SQLite implementation uses text identifiers and timestamps; SQLite stores BOOLEAN values as integers):

```sql
CREATE TABLE kudos (
    id UUID PRIMARY KEY,
    giver_user_id UUID NOT NULL REFERENCES users(id),
    recipient_user_id UUID NOT NULL REFERENCES users(id),
    message VARCHAR(240) NOT NULL,
    is_visible BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (CHAR_LENGTH(TRIM(message)) BETWEEN 1 AND 240)
);

CREATE INDEX kudos_public_feed_order
    ON kudos (is_visible, created_at DESC);
```

`is_visible` controls whether a kudos appears in public dashboard queries. New entries default to `TRUE`. Hiding an entry sets it to `FALSE`, retaining the row while excluding it from public feed results. Public feed queries must include `WHERE is_visible = TRUE`; filtering only in the browser is insufficient. Permanent deletion removes the row from the Kudos table.

### 4.2 API behavior

- `POST /api/kudos`: create an entry for the authenticated user; validate the recipient and non-blank message on the server. New entries use `is_visible = TRUE`.
- `GET /api/kudos`: return visible entries ordered by `created_at` descending, with the optional `since=week` filter applied on the server. Return public counts based only on visible entries.
- `GET /api/admin/kudos`: return all entries, including hidden ones, for authorized administrator review.
- `POST /api/admin/kudos/{id}/hide`: require an authenticated administrator and set `is_visible = FALSE`.
- `DELETE /api/admin/kudos/{id}`: require an authenticated administrator and permanently delete the entry.

These routes are implemented in the Express application.

### 4.3 Authorization and moderation

- The server authenticates API requests using the OIDC-backed session and checks the caller's administrator role for moderation operations.
- The client may omit moderation controls for ordinary users, but this is only a usability measure; server-side authorization is authoritative.
- Requests from non-administrators to moderation endpoints are rejected and do not change stored data.
- Hiding is reversible by a future authorized moderation operation that sets `is_visible = TRUE`; deletion is permanent and is not reversible through the Kudos feature.

### 4.4 Runtime configuration

1. Install dependencies with `npm install`.
2. Copy `.env.example` to `.env` and set `APP_BASE_URL`, `DATABASE_PATH`, and a unique `SESSION_SECRET` of at least 32 characters.
3. Configure `OIDC_ISSUER` and `OIDC_CLIENT_ID` for the organization's OIDC provider. Set `OIDC_CLIENT_SECRET` if the provider uses a confidential client.
4. Register `${APP_BASE_URL}/auth/callback` as an allowed redirect URI with the provider.
5. Set `OIDC_ADMIN_CLAIM` and `OIDC_ADMIN_VALUE` to the claim path and exact role/group value that the provider includes in the verified ID token for administrators. Never grant administrator access based on client-submitted data.
6. Run `npm start`; run the API test suite with `npm test`.

The example issuer and client values are placeholders. Do not use them as production configuration, and do not commit `.env` or provider secrets.

## 5. Implementation boundary

The application code implements shared persistence, OIDC integration, self-recipient rejection, public visibility filtering, and administrator moderation endpoints. Real sign-in and administrator role mapping remain dependent on the organization's OIDC configuration and must be tested against that provider before deployment. No real provider credentials, registered users, or production administrator authentication are included in this repository.
