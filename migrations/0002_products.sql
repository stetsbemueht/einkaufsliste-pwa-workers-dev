CREATE TABLE products (
 id TEXT PRIMARY KEY, barcode TEXT NOT NULL UNIQUE CHECK(length(barcode)=14 AND barcode NOT GLOB '*[^0-9]*'),
 barcode_format TEXT NOT NULL, name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 160),
 brand TEXT NOT NULL DEFAULT '', package_size TEXT NOT NULL DEFAULT '',
 category_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
 store_id TEXT REFERENCES stores(id) ON DELETE SET NULL, image_url TEXT,
 source TEXT NOT NULL CHECK(source IN ('manual','openfoodfacts','openbeautyfacts','openproductsfacts')),
 source_product_id TEXT, manually_verified INTEGER NOT NULL DEFAULT 0 CHECK(manually_verified IN (0,1)),
 version INTEGER NOT NULL DEFAULT 1 CHECK(version>0), created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 last_lookup_at TEXT, expires_at TEXT, generation TEXT NOT NULL
);
CREATE INDEX products_expiry ON products(expires_at);
CREATE INDEX products_category ON products(category_id);
CREATE INDEX products_store ON products(store_id);
CREATE TABLE product_lookup_cache (barcode TEXT PRIMARY KEY, expires_at TEXT NOT NULL);
ALTER TABLE shopping_items ADD COLUMN product_id TEXT REFERENCES products(id) ON DELETE SET NULL;
ALTER TABLE shopping_items ADD COLUMN barcode TEXT;
CREATE INDEX items_product ON shopping_items(product_id);
ALTER TABLE sync_operations ADD COLUMN entity TEXT NOT NULL DEFAULT 'item' CHECK(entity IN ('item','product'));
ALTER TABLE sync_operations ADD COLUMN conflict TEXT;

DROP TRIGGER apply_operation;
CREATE TRIGGER apply_operation AFTER INSERT ON sync_operations
WHEN NEW.entity='item' AND NEW.generation=(SELECT value FROM application_settings WHERE key='generation')
BEGIN
 INSERT OR IGNORE INTO shopping_items
 (id,name,normalized_name,quantity,category_id,store_id,completed,sort_order,created_at,updated_at,created_by,updated_by,version,deleted,generation,product_id,barcode)
 SELECT NEW.item_id,COALESCE(json_extract(NEW.patch,'$.name'),''),COALESCE(json_extract(NEW.patch,'$.normalizedName'),''),
 COALESCE(json_extract(NEW.patch,'$.quantity'),''),(SELECT id FROM categories WHERE id=json_extract(NEW.patch,'$.categoryId')),
 (SELECT id FROM stores WHERE id=json_extract(NEW.patch,'$.storeId')),COALESCE(json_extract(NEW.patch,'$.completed'),0),
 COALESCE(json_extract(NEW.patch,'$.sortOrder'),0),NEW.created_at,NEW.created_at,NEW.actor_id,NEW.actor_id,1,
 CASE NEW.kind WHEN 'delete' THEN 1 ELSE 0 END,NEW.generation,
 (SELECT id FROM products WHERE id=json_extract(NEW.patch,'$.productId')),json_extract(NEW.patch,'$.barcode')
 WHERE NEW.kind IN ('create','delete');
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
 deleted=0,version=version+1,updated_at=NEW.created_at,updated_by=NEW.actor_id
 WHERE id=NEW.item_id AND generation=NEW.generation AND
 ((NEW.kind='patch' AND deleted=0) OR (NEW.kind='restore' AND deleted=1 AND version=NEW.base_version));
 UPDATE shopping_items SET deleted=1,version=version+1,updated_at=NEW.created_at,updated_by=NEW.actor_id
 WHERE id=NEW.item_id AND generation=NEW.generation AND NEW.kind='delete' AND deleted=0;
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
 'version',NEW.version,'deleted',json(CASE NEW.deleted WHEN 1 THEN 'true' ELSE 'false' END),'productId',NEW.product_id,'barcode',NEW.barcode),NEW.generation);
END;
CREATE TRIGGER item_update_log AFTER UPDATE ON shopping_items BEGIN
 INSERT INTO sync_changes(entity_type,entity_id,payload,generation) VALUES('item',NEW.id,
 json_object('id',NEW.id,'name',NEW.name,'quantity',NEW.quantity,'categoryId',NEW.category_id,'storeId',NEW.store_id,
 'completed',json(CASE NEW.completed WHEN 1 THEN 'true' ELSE 'false' END),'sortOrder',NEW.sort_order,
 'createdAt',NEW.created_at,'updatedAt',NEW.updated_at,'createdBy',NEW.created_by,'updatedBy',NEW.updated_by,
 'version',NEW.version,'deleted',json(CASE NEW.deleted WHEN 1 THEN 'true' ELSE 'false' END),'productId',NEW.product_id,'barcode',NEW.barcode),NEW.generation);
END;
CREATE TRIGGER products_insert_log AFTER INSERT ON products BEGIN
 INSERT INTO sync_changes(entity_type,entity_id,payload,generation) VALUES('product',NEW.id,'{}',NEW.generation);
END;
CREATE TRIGGER products_update_log AFTER UPDATE ON products BEGIN
 INSERT INTO sync_changes(entity_type,entity_id,payload,generation) VALUES('product',NEW.id,'{}',NEW.generation);
END;
