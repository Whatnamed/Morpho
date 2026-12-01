CREATE TABLE project (id TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT;
CREATE TABLE objects (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('image','document','topic','link','deliverable')),
 head_revision_id TEXT NOT NULL, row_version INTEGER NOT NULL CHECK(row_version > 0), active INTEGER NOT NULL CHECK(active IN (0,1)),
 FOREIGN KEY(id,head_revision_id) REFERENCES revisions(object_id,id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TABLE revisions (id TEXT PRIMARY KEY, object_id TEXT NOT NULL REFERENCES objects(id) DEFERRABLE INITIALLY DEFERRED, content TEXT NOT NULL CHECK(json_valid(content)), UNIQUE(object_id,id)) STRICT;
CREATE TABLE assets (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, ownership TEXT NOT NULL, mime TEXT NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL) STRICT;
CREATE TABLE revision_assets (revision_id TEXT NOT NULL REFERENCES revisions(id), asset_id TEXT NOT NULL REFERENCES assets(id), role TEXT NOT NULL, PRIMARY KEY(revision_id,asset_id,role)) STRICT;
CREATE TABLE revision_inputs (revision_id TEXT NOT NULL REFERENCES revisions(id), input_id TEXT NOT NULL REFERENCES revisions(id), purpose TEXT NOT NULL, intent TEXT NOT NULL, PRIMARY KEY(revision_id,input_id,purpose), CHECK(revision_id != input_id)) STRICT;
CREATE TABLE instances (id TEXT PRIMARY KEY, object_id TEXT NOT NULL REFERENCES objects(id), fixed_revision_id TEXT, geometry TEXT NOT NULL CHECK(json_valid(geometry)), row_version INTEGER NOT NULL CHECK(row_version > 0), removed INTEGER NOT NULL CHECK(removed IN (0,1)), FOREIGN KEY(object_id,fixed_revision_id) REFERENCES revisions(object_id,id)) STRICT;
CREATE TRIGGER immutable_revision_update BEFORE UPDATE ON revisions BEGIN SELECT RAISE(ABORT,'Immutable revision'); END;
CREATE TRIGGER immutable_revision_delete BEFORE DELETE ON revisions BEGIN SELECT RAISE(ABORT,'Immutable revision'); END;
CREATE TRIGGER immutable_asset_update BEFORE UPDATE ON assets BEGIN SELECT RAISE(ABORT,'Immutable asset'); END;
CREATE TRIGGER immutable_asset_delete BEFORE DELETE ON assets BEGIN SELECT RAISE(ABORT,'Immutable asset'); END;
CREATE TRIGGER immutable_refs_update BEFORE UPDATE ON revision_assets BEGIN SELECT RAISE(ABORT,'Immutable reference'); END;
CREATE TRIGGER immutable_refs_delete BEFORE DELETE ON revision_assets BEGIN SELECT RAISE(ABORT,'Immutable reference'); END;
CREATE TRIGGER immutable_inputs_update BEFORE UPDATE ON revision_inputs BEGIN SELECT RAISE(ABORT,'Immutable source'); END;
CREATE TRIGGER immutable_inputs_delete BEFORE DELETE ON revision_inputs BEGIN SELECT RAISE(ABORT,'Immutable source'); END;
CREATE TRIGGER immutable_refs_insert BEFORE INSERT ON revision_assets WHEN EXISTS(SELECT 1 FROM objects WHERE head_revision_id=NEW.revision_id) BEGIN SELECT RAISE(ABORT,'Published revision'); END;
CREATE TRIGGER immutable_inputs_insert BEFORE INSERT ON revision_inputs WHEN EXISTS(SELECT 1 FROM objects WHERE head_revision_id=NEW.revision_id) BEGIN SELECT RAISE(ABORT,'Published revision'); END;
CREATE TABLE project_files (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, name TEXT NOT NULL, type TEXT NOT NULL, bytes REAL NOT NULL, mtime REAL NOT NULL, status TEXT NOT NULL, assetId TEXT REFERENCES assets(id)) STRICT;
CREATE TABLE asset_metadata (asset_id TEXT PRIMARY KEY REFERENCES assets(id), metadata TEXT NOT NULL, mtime REAL NOT NULL, ctime REAL NOT NULL) STRICT;
