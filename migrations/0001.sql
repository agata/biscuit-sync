CREATE TABLE owners (
  id TEXT PRIMARY KEY NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','unverified','blocked','review'))
) STRICT;
CREATE TABLE devices (
  digest TEXT PRIMARY KEY NOT NULL CHECK (length(digest)=64),
  owner TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  expires INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0,1))
) STRICT;
CREATE INDEX devices_owner ON devices(owner);
CREATE TABLE states (
  owner TEXT PRIMARY KEY NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  updated TEXT NOT NULL,
  workspace TEXT NOT NULL CHECK(json_valid(workspace)),
  last_change TEXT,
  last_hash TEXT
) STRICT;
