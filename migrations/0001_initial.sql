PRAGMA foreign_keys = ON;

CREATE TABLE application_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO application_settings VALUES ('generation', lower(hex(randomblob(16))));

CREATE TABLE users (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','member')),
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)), created_at INTEGER NOT NULL
);
CREATE TABLE passkey_credentials (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL, counter INTEGER NOT NULL DEFAULT 0, transports TEXT NOT NULL,
  name TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER
);
CREATE INDEX credentials_user ON passkey_credentials(user_id);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, user_agent TEXT NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);
CREATE INDEX sessions_expiry ON sessions(expires_at);
CREATE TABLE invitations (
  id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, created_by TEXT NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL, used_at INTEGER, revoked_at INTEGER
);
CREATE TABLE recovery_tokens (
  id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL REFERENCES users(id),
  created_by TEXT NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL, used_at INTEGER, revoked_at INTEGER
);
CREATE INDEX recovery_user ON recovery_tokens(user_id);
CREATE TABLE auth_challenges (
  id TEXT PRIMARY KEY, binding_hash TEXT NOT NULL UNIQUE, challenge TEXT NOT NULL, kind TEXT NOT NULL,
  user_id TEXT, context TEXT NOT NULL, expires_at INTEGER NOT NULL
);
CREATE INDEX challenges_expiry ON auth_challenges(expires_at);
CREATE TABLE rate_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, window_end INTEGER NOT NULL);
CREATE INDEX rate_limits_expiry ON rate_limits(window_end);

CREATE TABLE categories (
  id TEXT PRIMARY KEY, name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 80),
  sort_order REAL NOT NULL DEFAULT 0, icon TEXT NOT NULL DEFAULT '🛒'
);
CREATE TABLE stores (
  id TEXT PRIMARY KEY, name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 80),
  sort_order REAL NOT NULL DEFAULT 0, icon TEXT NOT NULL DEFAULT '🛒', is_default INTEGER NOT NULL DEFAULT 0 CHECK(is_default IN (0,1))
);
CREATE UNIQUE INDEX category_name ON categories(lower(name));
CREATE UNIQUE INDEX store_name ON stores(lower(name));
CREATE UNIQUE INDEX stores_one_default ON stores(is_default) WHERE is_default = 1;
CREATE TABLE shopping_items (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, normalized_name TEXT NOT NULL, quantity TEXT NOT NULL DEFAULT '',
  category_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
  store_id TEXT REFERENCES stores(id) ON DELETE SET NULL,
  completed INTEGER NOT NULL DEFAULT 0 CHECK(completed IN (0,1)), sort_order REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, created_by TEXT NOT NULL REFERENCES users(id),
  updated_by TEXT NOT NULL REFERENCES users(id), version INTEGER NOT NULL DEFAULT 1,
  deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)), generation TEXT NOT NULL
);
CREATE INDEX items_category ON shopping_items(category_id);
CREATE INDEX items_store ON shopping_items(store_id);
CREATE INDEX items_order ON shopping_items(deleted,sort_order,id);
CREATE TABLE item_suggestions (
  id TEXT PRIMARY KEY, normalized_name TEXT NOT NULL UNIQUE, name TEXT NOT NULL, quantity TEXT NOT NULL,
  category_id TEXT REFERENCES categories(id) ON DELETE SET NULL, store_id TEXT REFERENCES stores(id) ON DELETE SET NULL,
  use_count INTEGER NOT NULL DEFAULT 1 CHECK(use_count >= 1), last_used_at TEXT NOT NULL
);
CREATE INDEX suggestions_recent ON item_suggestions(last_used_at DESC);
CREATE TABLE sync_operations (
  id TEXT PRIMARY KEY, actor_id TEXT NOT NULL REFERENCES users(id), item_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('create','patch','delete','restore')), patch TEXT NOT NULL,
  base_version INTEGER, generation TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE import_guards (id TEXT PRIMARY KEY, valid INTEGER NOT NULL CHECK(valid=1));
CREATE INDEX operations_generation ON sync_operations(generation);
CREATE TABLE sync_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
  payload TEXT NOT NULL, generation TEXT NOT NULL
);
CREATE INDEX changes_generation_seq ON sync_changes(generation,seq);

-- Every operation is inserted once. These triggers run in the same D1 transaction,
-- so partial field updates never race with a separate read/modify/write cycle.
CREATE TRIGGER apply_operation AFTER INSERT ON sync_operations
WHEN NEW.generation = (SELECT value FROM application_settings WHERE key='generation')
BEGIN
  INSERT OR IGNORE INTO shopping_items
  (id,name,normalized_name,quantity,category_id,store_id,completed,sort_order,created_at,updated_at,created_by,updated_by,version,deleted,generation)
  SELECT NEW.item_id, COALESCE(json_extract(NEW.patch,'$.name'),''), COALESCE(json_extract(NEW.patch,'$.normalizedName'),''),
    COALESCE(json_extract(NEW.patch,'$.quantity'),''),(SELECT id FROM categories WHERE id=json_extract(NEW.patch,'$.categoryId')),(SELECT id FROM stores WHERE id=json_extract(NEW.patch,'$.storeId')),
    COALESCE(json_extract(NEW.patch,'$.completed'),0),COALESCE(json_extract(NEW.patch,'$.sortOrder'),0),
    NEW.created_at,NEW.created_at,NEW.actor_id,NEW.actor_id,1,CASE NEW.kind WHEN 'delete' THEN 1 ELSE 0 END,NEW.generation
  WHERE NEW.kind IN ('create','delete');

  UPDATE shopping_items SET
    name=CASE WHEN json_type(NEW.patch,'$.name') IS NOT NULL THEN json_extract(NEW.patch,'$.name') ELSE name END,
    normalized_name=CASE WHEN json_type(NEW.patch,'$.normalizedName') IS NOT NULL THEN json_extract(NEW.patch,'$.normalizedName') ELSE normalized_name END,
    quantity=CASE WHEN json_type(NEW.patch,'$.quantity') IS NOT NULL THEN json_extract(NEW.patch,'$.quantity') ELSE quantity END,
    category_id=CASE WHEN json_type(NEW.patch,'$.categoryId') IS NOT NULL THEN (SELECT id FROM categories WHERE id=json_extract(NEW.patch,'$.categoryId')) ELSE category_id END,
    store_id=CASE WHEN json_type(NEW.patch,'$.storeId') IS NOT NULL THEN (SELECT id FROM stores WHERE id=json_extract(NEW.patch,'$.storeId')) ELSE store_id END,
    completed=CASE WHEN json_type(NEW.patch,'$.completed') IS NOT NULL THEN json_extract(NEW.patch,'$.completed') ELSE completed END,
    sort_order=CASE WHEN json_type(NEW.patch,'$.sortOrder') IS NOT NULL THEN json_extract(NEW.patch,'$.sortOrder') ELSE sort_order END,
    deleted=0,version=version+1,updated_at=NEW.created_at,updated_by=NEW.actor_id
  WHERE id=NEW.item_id AND generation=NEW.generation AND
    ((NEW.kind='patch' AND deleted=0) OR (NEW.kind='restore' AND deleted=1 AND version=NEW.base_version));

  UPDATE shopping_items SET deleted=1,version=version+1,updated_at=NEW.created_at,updated_by=NEW.actor_id
  WHERE id=NEW.item_id AND generation=NEW.generation AND NEW.kind='delete' AND deleted=0;
END;

CREATE TRIGGER item_insert_log AFTER INSERT ON shopping_items BEGIN
  INSERT INTO sync_changes(entity_type,entity_id,payload,generation) VALUES ('item',NEW.id,
    json_object('id',NEW.id,'name',NEW.name,'quantity',NEW.quantity,'categoryId',NEW.category_id,'storeId',NEW.store_id,
    'completed',json(CASE NEW.completed WHEN 1 THEN 'true' ELSE 'false' END),'sortOrder',NEW.sort_order,
    'createdAt',NEW.created_at,'updatedAt',NEW.updated_at,'createdBy',NEW.created_by,'updatedBy',NEW.updated_by,
    'version',NEW.version,'deleted',json(CASE NEW.deleted WHEN 1 THEN 'true' ELSE 'false' END)),NEW.generation);
END;
CREATE TRIGGER item_update_log AFTER UPDATE ON shopping_items BEGIN
  INSERT INTO sync_changes(entity_type,entity_id,payload,generation) VALUES ('item',NEW.id,
    json_object('id',NEW.id,'name',NEW.name,'quantity',NEW.quantity,'categoryId',NEW.category_id,'storeId',NEW.store_id,
    'completed',json(CASE NEW.completed WHEN 1 THEN 'true' ELSE 'false' END),'sortOrder',NEW.sort_order,
    'createdAt',NEW.created_at,'updatedAt',NEW.updated_at,'createdBy',NEW.created_by,'updatedBy',NEW.updated_by,
    'version',NEW.version,'deleted',json(CASE NEW.deleted WHEN 1 THEN 'true' ELSE 'false' END)),NEW.generation);
END;
CREATE TRIGGER suggestion_from_item_insert AFTER INSERT ON shopping_items WHEN NEW.deleted=0 AND length(NEW.normalized_name)>0 BEGIN
  INSERT INTO item_suggestions(id,normalized_name,name,quantity,category_id,store_id,use_count,last_used_at)
  VALUES(NEW.normalized_name,NEW.normalized_name,NEW.name,NEW.quantity,NEW.category_id,NEW.store_id,1,NEW.updated_at)
  ON CONFLICT(normalized_name) DO UPDATE SET name=excluded.name,quantity=excluded.quantity,
    category_id=excluded.category_id,store_id=excluded.store_id,use_count=use_count+1,last_used_at=excluded.last_used_at;
END;
CREATE TRIGGER suggestion_from_item_update AFTER UPDATE OF name,quantity,category_id,store_id ON shopping_items
WHEN NEW.deleted=0 AND length(NEW.normalized_name)>0 AND
 (OLD.name IS NOT NEW.name OR OLD.quantity IS NOT NEW.quantity OR OLD.category_id IS NOT NEW.category_id OR OLD.store_id IS NOT NEW.store_id)
BEGIN
  INSERT INTO item_suggestions(id,normalized_name,name,quantity,category_id,store_id,use_count,last_used_at)
  VALUES(NEW.normalized_name,NEW.normalized_name,NEW.name,NEW.quantity,NEW.category_id,NEW.store_id,1,NEW.updated_at)
  ON CONFLICT(normalized_name) DO UPDATE SET name=excluded.name,quantity=excluded.quantity,
    category_id=excluded.category_id,store_id=excluded.store_id,last_used_at=excluded.last_used_at;
END;
CREATE TRIGGER suggestions_insert_log AFTER INSERT ON item_suggestions BEGIN
 INSERT INTO sync_changes(entity_type,entity_id,payload,generation)
 VALUES('suggestion',NEW.id,'{}',(SELECT value FROM application_settings WHERE key='generation'));
END;
CREATE TRIGGER suggestions_update_log AFTER UPDATE ON item_suggestions BEGIN
 INSERT INTO sync_changes(entity_type,entity_id,payload,generation)
 VALUES('suggestion',NEW.id,'{}',(SELECT value FROM application_settings WHERE key='generation'));
END;
CREATE TRIGGER categories_insert_log AFTER INSERT ON categories BEGIN
 INSERT INTO sync_changes(entity_type,entity_id,payload,generation) VALUES('category',NEW.id,'{}',(SELECT value FROM application_settings WHERE key='generation'));
END;
CREATE TRIGGER categories_update_log AFTER UPDATE ON categories BEGIN
 INSERT INTO sync_changes(entity_type,entity_id,payload,generation) VALUES('category',NEW.id,'{}',(SELECT value FROM application_settings WHERE key='generation'));
END;
CREATE TRIGGER categories_delete_log AFTER DELETE ON categories BEGIN
 INSERT INTO sync_changes(entity_type,entity_id,payload,generation) VALUES('category',OLD.id,'{}',(SELECT value FROM application_settings WHERE key='generation'));
END;
CREATE TRIGGER stores_insert_log AFTER INSERT ON stores BEGIN
 INSERT INTO sync_changes(entity_type,entity_id,payload,generation) VALUES('store',NEW.id,'{}',(SELECT value FROM application_settings WHERE key='generation'));
END;
CREATE TRIGGER stores_update_log AFTER UPDATE ON stores BEGIN
 INSERT INTO sync_changes(entity_type,entity_id,payload,generation) VALUES('store',NEW.id,'{}',(SELECT value FROM application_settings WHERE key='generation'));
END;
CREATE TRIGGER stores_delete_log AFTER DELETE ON stores BEGIN
 INSERT INTO sync_changes(entity_type,entity_id,payload,generation) VALUES('store',OLD.id,'{}',(SELECT value FROM application_settings WHERE key='generation'));
END;

INSERT INTO categories(id,name,sort_order,icon) VALUES
 ('fruit','Obst und Gemüse',0,'🥕'),('bread','Brot und Backwaren',1,'🥐'),('dairy','Milchprodukte',2,'🥛'),
 ('meat','Fleisch und Fisch',3,'🥩'),('drinks','Getränke',4,'🧃'),('frozen','Tiefkühlprodukte',5,'🧊'),
 ('pantry','Konserven und Vorräte',6,'🥫'),('snacks','Süßigkeiten und Snacks',7,'🍫'),
 ('drugstore','Drogerie',8,'🧴'),('household','Haushalt',9,'🏠'),('other','Sonstiges',10,'🛒');
INSERT INTO stores(id,name,sort_order,is_default) VALUES ('edeka','Edeka',0,1),('rewe','Rewe',1,0),('dm','DM',2,0);
