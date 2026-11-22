import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  index,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { businesses, users } from "../businesses/businesses.schema";

export const mergeEntity = pgEnum("merge_entity", ["vendor", "product"]);

const businessId = () =>
  uuid("business_id")
    .notNull()
    .references(() => businesses.id, { onDelete: "cascade" });
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const vendors = pgTable(
  "vendors",
  {
    id: uuid("id").primaryKey(),
    businessId: businessId(),
    displayName: text("display_name").notNull(),
    nameNorm: text("name_norm").notNull(),
    gstin: text("gstin"),
    stateCode: text("state_code"),
    phone: text("phone"),
    mergedIntoId: uuid("merged_into_id").references((): AnyPgColumn => vendors.id),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("vendors_business_live_idx").on(t.businessId).where(sql`${t.mergedIntoId} is null`),
    uniqueIndex("vendors_business_gstin_live_idx")
      .on(t.businessId, t.gstin)
      .where(sql`${t.gstin} is not null and ${t.mergedIntoId} is null`),
  ],
);

export const vendorAliases = pgTable(
  "vendor_aliases",
  {
    id: uuid("id").primaryKey(),
    businessId: businessId(),
    vendorId: uuid("vendor_id")
      .notNull()
      .references(() => vendors.id),
    aliasRaw: text("alias_raw").notNull(),
    aliasNorm: text("alias_norm").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("vendor_aliases_business_norm_uq").on(t.businessId, t.aliasNorm),
    index("vendor_aliases_vendor_idx").on(t.vendorId),
  ],
);

export const products = pgTable(
  "products",
  {
    id: uuid("id").primaryKey(),
    businessId: businessId(),
    vendorId: uuid("vendor_id")
      .notNull()
      .references(() => vendors.id),
    displayName: text("display_name").notNull(),
    nameNorm: text("name_norm").notNull(),
    hsnSac: text("hsn_sac"),
    unit: text("unit"),
    masterProductId: uuid("master_product_id"),
    /**
     * This party's pack size for the item (docs/CUSTOMER_SPECS_PLAN.md B7): 1 `pack_unit` holds
     * `pack_qty` `pack_qty_unit`, e.g. 1 box = 0.2 kg. All three set, or all null. Since B10 only a mirror
     * of the latest product_pack_specs row, for an older image during a deploy: never read as the size.
     */
    packUnit: text("pack_unit"),
    packQty: numeric("pack_qty", { precision: 14, scale: 6 }),
    packQtyUnit: text("pack_qty_unit"),
    mergedIntoId: uuid("merged_into_id").references((): AnyPgColumn => products.id),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("products_vendor_live_idx").on(t.vendorId).where(sql`${t.mergedIntoId} is null`),
    index("products_business_idx").on(t.businessId),
  ],
);

export const productAliases = pgTable(
  "product_aliases",
  {
    id: uuid("id").primaryKey(),
    businessId: businessId(),
    vendorId: uuid("vendor_id")
      .notNull()
      .references(() => vendors.id),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id),
    aliasRaw: text("alias_raw").notNull(),
    aliasNorm: text("alias_norm").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("product_aliases_vendor_norm_uq").on(t.vendorId, t.aliasNorm),
    index("product_aliases_product_idx").on(t.productId),
  ],
);

/**
 * A SKU's size per invoice unit (docs/CUSTOMER_SPECS_PLAN.md B10): 1 `pack_unit` holds `pack_qty`
 * `pack_qty_unit`, and 1 piece of it is `each_qty` `each_qty_unit` (1 small box = 6 pcs, 1 piece = 200 g).
 * The piece size is this SKU's, never the stock item's.
 */
export const productPackSpecs = pgTable(
  "product_pack_specs",
  {
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    businessId: businessId(),
    packUnit: text("pack_unit").notNull(),
    packQty: numeric("pack_qty", { precision: 14, scale: 6 }).notNull(),
    packQtyUnit: text("pack_qty_unit").notNull(),
    eachQty: numeric("each_qty", { precision: 14, scale: 6 }),
    eachQtyUnit: text("each_qty_unit"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "product_pack_specs_pk", columns: [t.productId, t.packUnit] }),
    index("product_pack_specs_business_idx").on(t.businessId),
  ],
);

export const mergeEvents = pgTable(
  "merge_events",
  {
    id: uuid("id").primaryKey(),
    businessId: businessId(),
    entity: mergeEntity("entity").notNull(),
    survivorId: uuid("survivor_id").notNull(),
    mergedIds: uuid("merged_ids").array().notNull(),
    details: jsonb("details").notNull(),
    performedBy: uuid("performed_by")
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index("merge_events_business_created_idx").on(t.businessId, t.createdAt.desc())],
);
