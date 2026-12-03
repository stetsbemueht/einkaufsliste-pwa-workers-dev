ALTER TABLE sessions ADD COLUMN auth_method TEXT NOT NULL DEFAULT 'passkey' CHECK(auth_method IN ('passkey','shared-link'));
ALTER TABLE sessions ADD COLUMN provider_hash TEXT;
CREATE INDEX sessions_method_user ON sessions(auth_method,user_id);
