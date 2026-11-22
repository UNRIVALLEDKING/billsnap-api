-- Each live product's single pack size becomes its first row in product_pack_specs (CUSTOMER_SPECS_PLAN B10).
-- A merged product's size was never read through the product it merged into, so it is not copied.
-- products.pack_* stays as it is, for the image still running during a deploy.
INSERT INTO "product_pack_specs" ("product_id", "business_id", "pack_unit", "pack_qty", "pack_qty_unit", "updated_at")
SELECT "id", "business_id", lower(btrim("pack_unit")), "pack_qty", lower(btrim("pack_qty_unit")), "updated_at"
FROM "products"
WHERE "merged_into_id" IS NULL
	AND btrim("pack_unit") <> ''
	AND "pack_qty" IS NOT NULL
	AND btrim("pack_qty_unit") <> ''
ON CONFLICT ("product_id", "pack_unit") DO NOTHING;
