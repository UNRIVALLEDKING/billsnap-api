import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { Executor } from "../../platform/db/client";
import { dec, fmt } from "../../shared/money";
import { billLineItems, bills } from "../bills/bills.schema";
import { itemUnits, masterProducts } from "../inventory/inventory.schema";
import {
  confirmedLineFactor,
  type ItemUnitFactor,
  normalizeUnit,
  type PackSpec,
} from "../inventory/units";
import { productPackSpecs, products } from "./catalog.schema";

/**
 * A SKU's size per invoice unit (docs/CUSTOMER_SPECS_PLAN.md B10). This is the one place the sizes are
 * read and written: products.pack_* only mirrors the latest one, for an older image during a deploy.
 * Callers that write have already checked the product is the business's, and hold lockCatalog.
 */

export type PackSize = PackSpec & { updatedAt: Date };
export type PackSizes = ReadonlyMap<string, readonly PackSize[]>;

export type PackSizeView = {
  pack_unit: string;
  pack_qty: string;
  pack_qty_unit: string;
  each_qty: string | null;
  each_qty_unit: string | null;
};

/** Sizes by product id, each product's in unit order: of `productIds`, or of the whole business. */
export async function loadPackSpecs(
  x: Executor,
  businessId: string,
  productIds?: Iterable<string>,
): Promise<Map<string, PackSize[]>> {
  const ids = productIds === undefined ? null : [...new Set(productIds)];
  const out = new Map<string, PackSize[]>();
  if (ids?.length === 0) return out;
  const rows = await x
    .select()
    .from(productPackSpecs)
    .where(
      and(
        eq(productPackSpecs.businessId, businessId),
        ids ? inArray(productPackSpecs.productId, ids) : undefined,
      ),
    )
    .orderBy(asc(productPackSpecs.packUnit));
  for (const { productId, businessId: _, ...size } of rows) {
    const list = out.get(productId) ?? [];
    list.push(size);
    out.set(productId, list);
  }
  return out;
}

/** The size of 1 `unit` of a SKU, or null. */
export function packSizeFor(
  sizes: PackSizes,
  productId: string | null | undefined,
  unit: string,
): PackSize | null {
  if (!productId) return null;
  const wanted = normalizeUnit(unit);
  return sizes.get(productId)?.find((s) => s.packUnit === wanted) ?? null;
}

export function packSizeView(s: PackSpec): PackSizeView {
  return {
    pack_unit: s.packUnit,
    pack_qty: dec(s.packQty).toFixed(),
    pack_qty_unit: s.packQtyUnit,
    each_qty: s.eachQty == null ? null : dec(s.eachQty).toFixed(),
    each_qty_unit: s.eachQtyUnit ?? null,
  };
}

/** The size saved last, which the product's own pack_* fields show. */
export function latestSize(sizes: readonly PackSize[] | undefined): PackSize | null {
  let latest: PackSize | null = null;
  for (const s of sizes ?? []) if (!latest || s.updatedAt > latest.updatedAt) latest = s;
  return latest;
}

async function mirrorLatest(x: Executor, businessId: string, productId: string): Promise<void> {
  const latest = latestSize((await loadPackSpecs(x, businessId, [productId])).get(productId));
  await x
    .update(products)
    .set({
      packUnit: latest?.packUnit ?? null,
      packQty: latest?.packQty ?? null,
      packQtyUnit: latest?.packQtyUnit ?? null,
      updatedAt: new Date(),
    })
    .where(and(eq(products.id, productId), eq(products.businessId, businessId)));
}

/** Writes the size of one unit, whole: no piece size given means the SKU has none. */
export async function savePackSpec(
  x: Executor,
  businessId: string,
  productId: string,
  spec: PackSpec,
): Promise<void> {
  const size = {
    packQty: fmt(spec.packQty, 6),
    packQtyUnit: normalizeUnit(spec.packQtyUnit),
    eachQty: spec.eachQty == null ? null : fmt(spec.eachQty, 6),
    eachQtyUnit: spec.eachQtyUnit == null ? null : normalizeUnit(spec.eachQtyUnit),
    updatedAt: new Date(),
  };
  await x
    .insert(productPackSpecs)
    .values({ productId, businessId, packUnit: normalizeUnit(spec.packUnit), ...size })
    .onConflictDoUpdate({
      target: [productPackSpecs.productId, productPackSpecs.packUnit],
      set: size,
      setWhere: eq(productPackSpecs.businessId, businessId),
    });
  await mirrorLatest(x, businessId, productId);
}

/** Removes the size of `unit`, or with null all of the SKU's sizes. */
export async function deletePackSpecs(
  x: Executor,
  businessId: string,
  productId: string,
  unit: string | null,
): Promise<void> {
  await x
    .delete(productPackSpecs)
    .where(
      and(
        eq(productPackSpecs.businessId, businessId),
        eq(productPackSpecs.productId, productId),
        unit === null ? undefined : eq(productPackSpecs.packUnit, normalizeUnit(unit)),
      ),
    );
  await mirrorLatest(x, businessId, productId);
}

/**
 * For products about to merge into `keepId`: moves their sizes to it, the kept product winning a clash on
 * a unit (then the earlier of `mergeIds`). Call before bill lines are repointed. Lines confirmed before
 * factors were stored would follow the merged sizes on the next replay, so theirs is stored first.
 */
export async function movePackSpecs(
  x: Executor,
  businessId: string,
  keepId: string,
  mergeIds: string[],
): Promise<void> {
  const all = [keepId, ...mergeIds];
  const sizes = await loadPackSpecs(x, businessId, all);
  if (sizes.size === 0) return;
  await storeUnstoredFactors(x, businessId, all, sizes);

  for (const id of mergeIds) {
    for (const size of sizes.get(id) ?? []) {
      await x
        .insert(productPackSpecs)
        .values({ ...size, productId: keepId, businessId })
        .onConflictDoNothing({ target: [productPackSpecs.productId, productPackSpecs.packUnit] });
    }
  }
  await x
    .delete(productPackSpecs)
    .where(
      and(
        eq(productPackSpecs.businessId, businessId),
        inArray(productPackSpecs.productId, mergeIds),
      ),
    );
  await mirrorLatest(x, businessId, keepId);
}

/** Stores what replay counts today on the confirmed lines that have no stored factor. */
async function storeUnstoredFactors(
  x: Executor,
  businessId: string,
  productIds: string[],
  sizes: PackSizes,
): Promise<void> {
  const lines = await x
    .select({
      id: billLineItems.id,
      productId: billLineItems.productId,
      itemId: masterProducts.id,
      stockUnit: masterProducts.standardUnit,
      unit: billLineItems.unit,
      stockFactor: billLineItems.stockFactor,
      stockFactorSource: billLineItems.stockFactorSource,
    })
    .from(billLineItems)
    .innerJoin(bills, eq(billLineItems.billId, bills.id))
    .innerJoin(masterProducts, eq(billLineItems.masterProductId, masterProducts.id))
    .where(
      and(
        eq(billLineItems.businessId, businessId),
        eq(bills.businessId, businessId),
        eq(masterProducts.businessId, businessId),
        eq(bills.status, "confirmed"),
        inArray(billLineItems.productId, productIds),
        isNull(billLineItems.stockFactorSource),
      ),
    );
  if (lines.length === 0) return;
  const units = await x
    .select({
      itemId: itemUnits.masterProductId,
      unit: itemUnits.unit,
      perUnit: itemUnits.perUnit,
    })
    .from(itemUnits)
    .where(
      and(
        eq(itemUnits.businessId, businessId),
        inArray(itemUnits.masterProductId, [...new Set(lines.map((l) => l.itemId))]),
      ),
    );
  for (const l of lines) {
    const own: ItemUnitFactor[] = units.filter((u) => u.itemId === l.itemId);
    const spec = packSizeFor(sizes, l.productId, l.unit);
    const found = confirmedLineFactor(l, l.stockUnit, own, spec);
    if (!found) continue;
    await x
      .update(billLineItems)
      .set({ stockFactor: fmt(found.factor, 6), stockFactorSource: found.source })
      .where(and(eq(billLineItems.id, l.id), eq(billLineItems.businessId, businessId)));
  }
}
