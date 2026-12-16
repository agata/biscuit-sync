-- Only keyed fingerprints are indexed. Keep the lookup key separate from the OTP key.
CREATE TABLE email_identities (
  address TEXT PRIMARY KEY NOT NULL CHECK(length(address)=64),
  owner TEXT NOT NULL UNIQUE REFERENCES owners(id) ON DELETE CASCADE,
  verified INTEGER NOT NULL CHECK(verified IN (0,1))
) STRICT;

CREATE TABLE email_challenges (
  id TEXT PRIMARY KEY NOT NULL,
  address TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK(purpose IN ('login','register')),
  owner TEXT NOT NULL,
  proof TEXT NOT NULL,
  created INTEGER NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0 CHECK(sent IN (0,1)),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
  consumed TEXT
) STRICT;
CREATE INDEX challenges_address ON email_challenges(address,created);
CREATE INDEX challenges_created ON email_challenges(created);

ALTER TABLE devices ADD COLUMN kind TEXT NOT NULL DEFAULT 'device' CHECK(kind IN ('device','email'));
ALTER TABLE devices ADD COLUMN refresh_digest TEXT;
ALTER TABLE devices ADD COLUMN refresh_expires INTEGER;
CREATE UNIQUE INDEX devices_refresh ON devices(refresh_digest) WHERE refresh_digest IS NOT NULL;
ALTER TABLE devices ADD COLUMN session_id TEXT;
CREATE UNIQUE INDEX devices_session ON devices(session_id) WHERE session_id IS NOT NULL;
CREATE INDEX devices_expiry ON devices(refresh_expires) WHERE refresh_expires IS NOT NULL;
