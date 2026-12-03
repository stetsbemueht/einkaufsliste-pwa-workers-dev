ALTER TABLE shopping_items ADD COLUMN history_hidden INTEGER NOT NULL DEFAULT 0 CHECK(history_hidden IN (0,1));
ALTER TABLE shopping_items ADD COLUMN last_operation_id TEXT;
CREATE INDEX items_duplicate_name ON shopping_items(store_id,normalized_name) WHERE deleted=0;
CREATE INDEX items_duplicate_barcode ON shopping_items(store_id,barcode) WHERE deleted=0;

-- Rebuild the receipt table to extend its entity CHECK without replaying any
-- historical operation. The old receipts, including product conflicts, survive.
DROP TRIGGER apply_operation;
DROP TRIGGER apply_product_operation;
ALTER TABLE sync_operations RENAME TO sync_operations_previous;
CREATE TABLE sync_operations (
 id TEXT PRIMARY KEY, actor_id TEXT NOT NULL REFERENCES users(id), item_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('create','patch','delete','restore')), patch TEXT NOT NULL,
 base_version INTEGER, generation TEXT NOT NULL, created_at TEXT NOT NULL,
 entity TEXT NOT NULL DEFAULT 'item' CHECK(entity IN ('item','product','history','suggestion')),
 conflict TEXT, duplicate TEXT,
 allow_duplicate INTEGER NOT NULL DEFAULT 0 CHECK(allow_duplicate IN (0,1)),
 completed_only INTEGER NOT NULL DEFAULT 0 CHECK(completed_only IN (0,1)), undo_of TEXT,
 worker_protocol INTEGER NOT NULL DEFAULT 1 CHECK(worker_protocol>=1)
);
INSERT INTO sync_operations(id,actor_id,item_id,kind,patch,base_version,generation,created_at,entity,conflict)
 SELECT id,actor_id,item_id,kind,patch,base_version,generation,created_at,entity,conflict FROM sync_operations_previous;
DROP TABLE sync_operations_previous;
CREATE INDEX operations_generation ON sync_operations(generation);

-- A still-running legacy Worker must not acknowledge an unsafe restore during
-- rollout. Abort its batch so the old client retains its original queue.
CREATE TRIGGER reject_legacy_restore BEFORE INSERT ON sync_operations
WHEN NEW.entity='item' AND NEW.kind='restore' AND NEW.worker_protocol<2
BEGIN
 SELECT RAISE(ABORT,'UPDATE_REQUIRED_FOR_RESTORE');
END;

-- Detection and create happen inside the same receipt transaction. Store the
-- conflicting item snapshot so a lost response/retry yields the same decision.
-- Only a new Worker understands these receipts. During migration-first rollout,
-- legacy Workers use worker_protocol=1 and keep their existing create behavior.
CREATE TRIGGER apply_operation AFTER INSERT ON sync_operations
WHEN NEW.entity='item' AND NEW.generation=(SELECT value FROM application_settings WHERE key='generation')
BEGIN
 UPDATE sync_operations SET duplicate=(
  SELECT json_object('existingItem',json_object(
   'id',existing.id,'name',existing.name,'quantity',existing.quantity,
   'categoryId',existing.category_id,'storeId',existing.store_id,
   'completed',json(CASE existing.completed WHEN 1 THEN 'true' ELSE 'false' END),
   'sortOrder',existing.sort_order,'createdAt',existing.created_at,'updatedAt',existing.updated_at,
   'createdBy',existing.created_by,'updatedBy',existing.updated_by,'version',existing.version,
   'deleted',json(CASE existing.deleted WHEN 1 THEN 'true' ELSE 'false' END),
   'historyHidden',json(CASE existing.history_hidden WHEN 1 THEN 'true' ELSE 'false' END),
   'lastOperationId',existing.last_operation_id,'productId',existing.product_id,'barcode',existing.barcode),
   'matchedBy',CASE
    WHEN existing.barcode=json_extract(NEW.patch,'$.barcode') THEN 'barcode'
    WHEN existing.product_id=json_extract(NEW.patch,'$.productId') THEN 'productId'
    WHEN existing.normalized_name=json_extract(NEW.patch,'$.normalizedName') THEN 'name'
    ELSE 'barcode' END)
  FROM shopping_items existing
  WHERE existing.deleted=0 AND existing.generation=NEW.generation AND existing.id<>NEW.item_id
   AND existing.store_id IS (SELECT id FROM stores WHERE id=json_extract(NEW.patch,'$.storeId'))
   AND (existing.normalized_name=json_extract(NEW.patch,'$.normalizedName')
    OR existing.product_id=json_extract(NEW.patch,'$.productId')
    OR COALESCE(existing.barcode,CASE WHEN existing.product_id LIKE 'gtin:%' THEN substr(existing.product_id,6) END)
     =COALESCE(json_extract(NEW.patch,'$.barcode'),CASE WHEN json_extract(NEW.patch,'$.productId') LIKE 'gtin:%' THEN substr(json_extract(NEW.patch,'$.productId'),6) END))
  ORDER BY CASE
   WHEN existing.barcode=json_extract(NEW.patch,'$.barcode') THEN 0
   WHEN existing.product_id=json_extract(NEW.patch,'$.productId') THEN 1
   ELSE 2 END,existing.id LIMIT 1
 ) WHERE id=NEW.id AND NEW.kind='create' AND NEW.allow_duplicate=0 AND NEW.worker_protocol>=2
  AND NOT EXISTS(SELECT 1 FROM shopping_items WHERE id=NEW.item_id);

 INSERT OR IGNORE INTO shopping_items
 (id,name,normalized_name,quantity,category_id,store_id,completed,sort_order,created_at,updated_at,created_by,updated_by,version,deleted,generation,product_id,barcode,last_operation_id)
 SELECT NEW.item_id,COALESCE(json_extract(NEW.patch,'$.name'),''),COALESCE(json_extract(NEW.patch,'$.normalizedName'),''),
 COALESCE(json_extract(NEW.patch,'$.quantity'),''),(SELECT id FROM categories WHERE id=json_extract(NEW.patch,'$.categoryId')),
 (SELECT id FROM stores WHERE id=json_extract(NEW.patch,'$.storeId')),COALESCE(json_extract(NEW.patch,'$.completed'),0),
 COALESCE(json_extract(NEW.patch,'$.sortOrder'),0),NEW.created_at,NEW.created_at,NEW.actor_id,NEW.actor_id,1,
 CASE NEW.kind WHEN 'delete' THEN 1 ELSE 0 END,NEW.generation,
 (SELECT id FROM products WHERE id=json_extract(NEW.patch,'$.productId')),json_extract(NEW.patch,'$.barcode'),NEW.id
 WHERE (NEW.kind='create' AND (SELECT duplicate FROM sync_operations WHERE id=NEW.id) IS NULL)
  OR (NEW.kind='delete' AND NEW.base_version IS NULL AND NEW.completed_only=0);

 UPDATE shopping_items SET
 name=CASE WHEN json_type(NEW.patch,'$.name') IS NOT NULL THEN json_extract(NEW.patch,'$.name') ELSE name END,
 normalized_name=CASE WHEN json_type(NEW.patch,'$.normalizedName') IS NOT NULL THEN json_extract(NEW.patch,'$.normalizedName') ELSE normalized_name END,
 quantity=CASE WHEN json_type(NEW.patch,'$.quantity') IS NOT NULL THEN json_extract(NEW.patch,'$.quantity') ELSE quantity END,
 category_id=CASE WHEN json_type(NEW.patch,'$.categoryId') IS NOT NULL THEN (SELECT id FROM categories WHERE id=json_extract(NEW.patch,'$.categoryId')) ELSE category_id END,
 store_id=CASE WHEN json_type(NEW.patch,'$.storeId') IS NOT NULL THEN (SELECT id FROM stores WHERE id=json_extract(NEW.patch,'$.storeId')) ELSE store_id END,
 completed=CASE WHEN json_type(NEW.patch,'$.completed') IS NOT NULL THEN json_extract(NEW.patch,'$.completed') ELSE completed END,
 sort_order=CASE WHEN json_type(NEW.patch,'$.sortOrder') IS NOT NULL THEN json_extract(NEW.patch,'$.sortOrder') ELSE sort_order END,
 product_id=CASE WHEN json_type(NEW.patch,'$.productId') IS NOT NULL THEN (SELECT id FROM products WHERE id=json_extract(NEW.patch,'$.productId')) ELSE product_id END,
 barcode=CASE WHEN json_type(NEW.patch,'$.barcode') IS NOT NULL THEN json_extract(NEW.patch,'$.barcode') ELSE barcode END,
 deleted=0,history_hidden=0,version=version+1,updated_at=NEW.created_at,updated_by=NEW.actor_id,last_operation_id=NEW.id
 WHERE id=NEW.item_id AND generation=NEW.generation
  AND (NEW.undo_of IS NULL OR last_operation_id=NEW.undo_of)
  AND ((NEW.kind='patch' AND deleted=0 AND (NEW.base_version IS NULL OR version=NEW.base_version))
   OR (NEW.kind='restore' AND deleted=1 AND version=NEW.base_version));

 UPDATE shopping_items SET deleted=1,version=version+1,updated_at=NEW.created_at,updated_by=NEW.actor_id,last_operation_id=NEW.id
 WHERE id=NEW.item_id AND generation=NEW.generation AND NEW.kind='delete' AND deleted=0
  AND (NEW.base_version IS NULL OR version=NEW.base_version) AND (NEW.completed_only=0 OR completed=1);
END;

CREATE TRIGGER apply_history_operation AFTER INSERT ON sync_operations
WHEN NEW.entity='history' AND NEW.kind='delete' AND NEW.generation=(SELECT value FROM application_settings WHERE key='generation')
BEGIN
 UPDATE shopping_items SET history_hidden=1,version=version+1,updated_at=NEW.created_at,updated_by=NEW.actor_id,last_operation_id=NEW.id
 WHERE id=NEW.item_id AND generation=NEW.generation AND deleted=1 AND history_hidden=0 AND version=NEW.base_version;
END;

CREATE TRIGGER apply_suggestion_operation AFTER INSERT ON sync_operations
WHEN NEW.entity='suggestion' AND NEW.kind='delete' AND NEW.generation=(SELECT value FROM application_settings WHERE key='generation')
BEGIN
 DELETE FROM item_suggestions WHERE NEW.item_id='*' OR id=NEW.item_id;
 -- Emit even when already empty: reset is authoritative for stale clients.
 INSERT INTO sync_changes(entity_type,entity_id,payload,generation) VALUES('suggestion',NEW.item_id,'{}',NEW.generation);
END;

CREATE TRIGGER apply_product_operation AFTER INSERT ON sync_operations
WHEN NEW.entity='product' AND NEW.generation=(SELECT value FROM application_settings WHERE key='generation')
BEGIN
 UPDATE sync_operations SET conflict='Die Produktzuordnung wurde auf einem anderen Gerät geändert. Bitte die gespeicherte Version prüfen.'
 WHERE id=NEW.id AND ((EXISTS(SELECT 1 FROM products WHERE id=NEW.item_id) AND COALESCE(NEW.base_version,0)!=(SELECT version FROM products WHERE id=NEW.item_id))
 OR (NOT EXISTS(SELECT 1 FROM products WHERE id=NEW.item_id) AND COALESCE(NEW.base_version,0)!=0));
 INSERT INTO products(id,barcode,barcode_format,name,brand,package_size,category_id,store_id,source,manually_verified,version,created_at,updated_at,generation)
 SELECT NEW.item_id,json_extract(NEW.patch,'$.barcode'),json_extract(NEW.patch,'$.barcodeFormat'),json_extract(NEW.patch,'$.name'),
 COALESCE(json_extract(NEW.patch,'$.brand'),''),COALESCE(json_extract(NEW.patch,'$.packageSize'),''),
 (SELECT id FROM categories WHERE id=json_extract(NEW.patch,'$.categoryId')),
 (SELECT id FROM stores WHERE id=json_extract(NEW.patch,'$.storeId')),'manual',1,1,NEW.created_at,NEW.created_at,NEW.generation
 WHERE NOT EXISTS(SELECT 1 FROM products WHERE id=NEW.item_id) AND (SELECT conflict FROM sync_operations WHERE id=NEW.id) IS NULL;
 UPDATE products SET
 name=CASE WHEN json_type(NEW.patch,'$.name') IS NOT NULL THEN json_extract(NEW.patch,'$.name') ELSE name END,
 brand=CASE WHEN json_type(NEW.patch,'$.brand') IS NOT NULL THEN json_extract(NEW.patch,'$.brand') ELSE brand END,
 package_size=CASE WHEN json_type(NEW.patch,'$.packageSize') IS NOT NULL THEN json_extract(NEW.patch,'$.packageSize') ELSE package_size END,
 category_id=CASE WHEN json_type(NEW.patch,'$.categoryId') IS NOT NULL THEN (SELECT id FROM categories WHERE id=json_extract(NEW.patch,'$.categoryId')) ELSE category_id END,
 store_id=CASE WHEN json_type(NEW.patch,'$.storeId') IS NOT NULL THEN (SELECT id FROM stores WHERE id=json_extract(NEW.patch,'$.storeId')) ELSE store_id END,
 manually_verified=1,expires_at=NULL,version=version+1,updated_at=NEW.created_at
 WHERE id=NEW.item_id AND version=NEW.base_version AND (SELECT conflict FROM sync_operations WHERE id=NEW.id) IS NULL;
 DELETE FROM product_lookup_cache WHERE barcode=json_extract(NEW.patch,'$.barcode');
END;

DROP TRIGGER item_insert_log;
DROP TRIGGER item_update_log;
CREATE TRIGGER item_insert_log AFTER INSERT ON shopping_items BEGIN
 INSERT INTO sync_changes(entity_type,entity_id,payload,generation) VALUES('item',NEW.id,
 json_object('id',NEW.id,'name',NEW.name,'quantity',NEW.quantity,'categoryId',NEW.category_id,'storeId',NEW.store_id,
 'completed',json(CASE NEW.completed WHEN 1 THEN 'true' ELSE 'false' END),'sortOrder',NEW.sort_order,
 'createdAt',NEW.created_at,'updatedAt',NEW.updated_at,'createdBy',NEW.created_by,'updatedBy',NEW.updated_by,
 'version',NEW.version,'deleted',json(CASE NEW.deleted WHEN 1 THEN 'true' ELSE 'false' END),'productId',NEW.product_id,'barcode',NEW.barcode,
 'historyHidden',json(CASE NEW.history_hidden WHEN 1 THEN 'true' ELSE 'false' END),'lastOperationId',NEW.last_operation_id),NEW.generation);
END;
CREATE TRIGGER item_update_log AFTER UPDATE ON shopping_items BEGIN
 INSERT INTO sync_changes(entity_type,entity_id,payload,generation) VALUES('item',NEW.id,
 json_object('id',NEW.id,'name',NEW.name,'quantity',NEW.quantity,'categoryId',NEW.category_id,'storeId',NEW.store_id,
 'completed',json(CASE NEW.completed WHEN 1 THEN 'true' ELSE 'false' END),'sortOrder',NEW.sort_order,
 'createdAt',NEW.created_at,'updatedAt',NEW.updated_at,'createdBy',NEW.created_by,'updatedBy',NEW.updated_by,
 'version',NEW.version,'deleted',json(CASE NEW.deleted WHEN 1 THEN 'true' ELSE 'false' END),'productId',NEW.product_id,'barcode',NEW.barcode,
 'historyHidden',json(CASE NEW.history_hidden WHEN 1 THEN 'true' ELSE 'false' END),'lastOperationId',NEW.last_operation_id),NEW.generation);
END;
