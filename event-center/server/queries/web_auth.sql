-- name: LockAdminSetup :exec
SELECT pg_advisory_xact_lock(748291043);

-- name: CountAdminUsers :one
SELECT count(*) FROM admin_users;

-- name: InsertAdminUser :one
INSERT INTO admin_users(id, username, email, password_hash, status)
VALUES(sqlc.arg('id'), sqlc.arg('username'), sqlc.narg('email'), sqlc.arg('password_hash'), 'active')
RETURNING id, username, email, password_hash, status, totp_secret_ciphertext, totp_enabled_at, totp_last_used_step, failed_login_count, locked_until, created_at, updated_at;

-- name: GetAdminUserByUsername :one
SELECT id, username, email, password_hash, status, totp_secret_ciphertext, totp_enabled_at, totp_last_used_step, failed_login_count, locked_until, created_at, updated_at
FROM admin_users
WHERE lower(username) = lower(sqlc.arg('username')) OR (email IS NOT NULL AND lower(email) = lower(sqlc.arg('username')));

-- name: GetAdminUserByID :one
SELECT id, username, email, password_hash, status, totp_secret_ciphertext, totp_enabled_at, totp_last_used_step, failed_login_count, locked_until, created_at, updated_at
FROM admin_users
WHERE id = sqlc.arg('id');

-- name: InsertAdminSession :one
INSERT INTO admin_sessions(id, user_id, token_hash, kind, ip, user_agent, expires_at)
VALUES(sqlc.arg('id'), sqlc.arg('user_id'), sqlc.arg('token_hash'), sqlc.arg('kind'), sqlc.arg('ip'), sqlc.arg('user_agent'), sqlc.arg('expires_at'))
RETURNING id, user_id, token_hash, kind, ip, user_agent, expires_at, revoked_at, created_at, last_seen_at;

-- name: ClearAdminTOTP :exec
UPDATE admin_users
SET totp_secret_ciphertext = NULL, totp_enabled_at = NULL, totp_last_used_step = NULL, updated_at = now()
WHERE id = sqlc.arg('id');

-- name: DeleteAllRecoveryCodes :exec
DELETE FROM admin_recovery_codes WHERE user_id = sqlc.arg('user_id');

-- name: DeleteAllPasskeys :exec
DELETE FROM admin_webauthn_credentials WHERE user_id = sqlc.arg('user_id');

-- name: RevokeAllAdminSessions :exec
UPDATE admin_sessions SET revoked_at = now() WHERE user_id = sqlc.arg('user_id') AND revoked_at IS NULL;

-- name: GetActiveAdminSessionByHash :one
SELECT id, user_id, token_hash, kind, ip, user_agent, expires_at, revoked_at, created_at, last_seen_at
FROM admin_sessions
WHERE token_hash = sqlc.arg('token_hash') AND revoked_at IS NULL AND expires_at > now();

-- name: TouchAdminSession :exec
UPDATE admin_sessions SET last_seen_at = now() WHERE id = sqlc.arg('id');

-- name: ListAdminSessionsByUser :many
SELECT id, user_id, token_hash, kind, ip, user_agent, expires_at, revoked_at, created_at, last_seen_at
FROM admin_sessions
WHERE user_id = sqlc.arg('user_id') AND kind = 'full' AND revoked_at IS NULL AND expires_at > now()
ORDER BY last_seen_at DESC, created_at DESC;

-- name: RevokeAdminSessionByID :execrows
UPDATE admin_sessions
SET revoked_at = now()
WHERE id = sqlc.arg('id') AND user_id = sqlc.arg('user_id') AND revoked_at IS NULL;

-- name: RevokeOtherAdminSessions :execrows
UPDATE admin_sessions
SET revoked_at = now()
WHERE user_id = sqlc.arg('user_id') AND id <> sqlc.arg('keep_session_id') AND revoked_at IS NULL;

-- name: RecordFailedAdminLogin :one
UPDATE admin_users
SET failed_login_count = failed_login_count + 1,
    locked_until = CASE WHEN failed_login_count + 1 >= sqlc.arg('max_attempts')::integer
                        THEN sqlc.arg('locked_until')::timestamptz
                        ELSE locked_until END,
    updated_at = now()
WHERE id = sqlc.arg('id')
RETURNING failed_login_count, locked_until;

-- name: ResetAdminLoginFailures :exec
UPDATE admin_users
SET failed_login_count = 0, locked_until = NULL, updated_at = now()
WHERE id = sqlc.arg('id');

-- name: UpdateAdminPassword :exec
UPDATE admin_users
SET password_hash = sqlc.arg('password_hash'), updated_at = now()
WHERE id = sqlc.arg('id');

-- name: CountAdminPasskeys :one
SELECT count(*) FROM admin_webauthn_credentials WHERE user_id = sqlc.arg('user_id');

-- name: CountUnusedRecoveryCodes :one
SELECT count(*) FROM admin_recovery_codes WHERE user_id = sqlc.arg('user_id') AND used_at IS NULL;

-- name: DeleteExpiredAdminSessions :execrows
DELETE FROM admin_sessions
WHERE expires_at < now() OR (revoked_at IS NOT NULL AND revoked_at < now() - interval '7 days');

-- name: DeleteExpiredWebAuthnChallenges :execrows
DELETE FROM admin_webauthn_challenges
WHERE expires_at < now() OR consumed_at IS NOT NULL;

-- name: SavePendingTOTPSecret :exec
UPDATE admin_users
SET totp_secret_ciphertext = sqlc.arg('ciphertext'), updated_at = now()
WHERE id = sqlc.arg('id');

-- name: EnableAdminTOTP :exec
UPDATE admin_users
SET totp_enabled_at = now(), totp_last_used_step = sqlc.arg('step')::bigint, updated_at = now()
WHERE id = sqlc.arg('id');

-- name: AdvanceTOTPStep :execrows
UPDATE admin_users
SET totp_last_used_step = sqlc.arg('step')::bigint, updated_at = now()
WHERE id = sqlc.arg('id')
  AND totp_enabled_at IS NOT NULL
  AND (totp_last_used_step IS NULL OR totp_last_used_step < sqlc.arg('step')::bigint);

-- name: InsertRecoveryCode :exec
INSERT INTO admin_recovery_codes(id, user_id, code_hash)
VALUES(sqlc.arg('id'), sqlc.arg('user_id'), sqlc.arg('code_hash'));

-- name: ConsumeRecoveryCode :execrows
UPDATE admin_recovery_codes
SET used_at = now()
WHERE admin_recovery_codes.id = (
    SELECT rc.id FROM admin_recovery_codes rc
    WHERE rc.user_id = sqlc.arg('user_id') AND rc.code_hash = sqlc.arg('code_hash') AND rc.used_at IS NULL
    LIMIT 1
    FOR UPDATE
);

-- name: InsertWebAuthnChallenge :exec
INSERT INTO admin_webauthn_challenges(id, user_id, purpose, session_data, expires_at)
VALUES(sqlc.arg('id'), sqlc.narg('user_id'), sqlc.arg('purpose'), sqlc.arg('session_data'), sqlc.arg('expires_at'));

-- name: ConsumeWebAuthnChallenge :one
UPDATE admin_webauthn_challenges
SET consumed_at = now()
WHERE id = sqlc.arg('id')
  AND purpose = sqlc.arg('purpose')
  AND consumed_at IS NULL
  AND expires_at > now()
RETURNING id, user_id, purpose, session_data, expires_at;

-- name: InsertPasskey :one
INSERT INTO admin_webauthn_credentials(id, user_id, name, credential_id, public_key, attestation_type, aaguid, sign_count, transports, backup_eligible, backup_state)
VALUES(sqlc.arg('id'), sqlc.arg('user_id'), sqlc.arg('name'), sqlc.arg('credential_id'), sqlc.arg('public_key'), sqlc.arg('attestation_type'), sqlc.arg('aaguid'), sqlc.arg('sign_count'), sqlc.arg('transports'), sqlc.arg('backup_eligible'), sqlc.arg('backup_state'))
RETURNING id, user_id, name, credential_id, public_key, attestation_type, aaguid, sign_count, transports, backup_eligible, backup_state, created_at, last_used_at;

-- name: ListPasskeysByUser :many
SELECT id, user_id, name, credential_id, public_key, attestation_type, aaguid, sign_count, transports, backup_eligible, backup_state, created_at, last_used_at
FROM admin_webauthn_credentials
WHERE user_id = sqlc.arg('user_id')
ORDER BY created_at ASC;

-- name: UpdatePasskeyUsage :exec
UPDATE admin_webauthn_credentials
SET sign_count = sqlc.arg('sign_count'), backup_state = sqlc.arg('backup_state'), last_used_at = now()
WHERE credential_id = sqlc.arg('credential_id');

-- name: DeletePasskeyByID :execrows
DELETE FROM admin_webauthn_credentials
WHERE id = sqlc.arg('id') AND user_id = sqlc.arg('user_id');
