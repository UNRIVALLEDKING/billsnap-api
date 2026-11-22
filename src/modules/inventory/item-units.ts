import Decimal from "decimal.js";
import { and, eq, gt, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type { Executor } from "../../platform/db/client";
import { AppError, notFound } from "../../platform/errors";
import { newId } from "../../shared/ids";
import { dec, fmt } from "../../shared/money";
import { billLineItems, bills } from "../bills/bills.schema";
import { unitCost } from "../costing/average";
import { inventoryTransactions, itemUnits, masterProducts, stockLots } from "./inventory.schema";
import { replayItems } from "./replay";
import {
  builtinFactor,
  type ItemUnitFactor,
  normalizeUnit,
  STORED_SOURCES,
  stockFactor,
} from "./units";

/**
 * An item's own units and pack sizes, and changing the unit it is counted in
 * (docs/BILL_ACCURACY_PLAN.md section 3). Every change replays the item, so stock already received in
 * that unit is re-counted with the new factor.
 */

const PER_UNIT_DP = 6;

const itemQuery = (db: Executor, businessId: string, id: string) =>
  db
    .select({
      id: masterProducts.id,
      displayName: masterProducts.displayName,
      standardUnit: masterProducts.standardUnit,
      reorderLevel: masterProducts.reorderLevel,
    })
    .from(masterProducts)
    .where(and(eq(masterProducts.businessId, businessId), eq(masterProducts.id, id)));

export async function readItem(db: Executor, businessId: string, id: string) {
  const [prod] = await itemQuery(db, businessId, id);
  if (!prod) throw notFound("master_product");
  return prod;
}

export async function lockItem(db: Executor, businessId: string, id: string) {
  const [prod] = await itemQuery(db, businessId, id).for("update");
  if (!prod) throw notFound("master_product");
  return prod;
}

const ownUnits = (db: Executor, id: string) =>
  db.select().from(itemUnits).where(eq(itemUnits.masterProductId, id));

/** Creates or replaces the item's factor for `unit` (as entered by the user), then replays the item. */
export async function setItemUnit(
  db: Executor,
  businessId: string,
  masterProductId: string,
  unitRaw: string,
  input: { perUnit: string; approx: boolean },
): Promise<void> {
  const prod = await lockItem(db, businessId, masterProductId);
  const unit = normalizeUnit(unitRaw);
  const builtin = builtinFactor(unit, prod.standardUnit);
  if (builtin) {
    throw new AppError(
      "unit_builtin",
      422,
      `1 ${unit} is always ${builtin.toFixed()} ${prod.standardUnit}; no factor is needed`,
    );
  }
  const perUnit = fmt(input.perUnit, PER_UNIT_DP);
  await db
    .insert(itemUnits)
    .values({
      id: newId(),
      businessId,
      masterProductId,
      unit,
      perUnit,
      approx: input.approx,
      source: "user",
    })
    .onConflictDoUpdate({
      target: [itemUnits.masterProductId, itemUnits.unit],
      set: { perUnit, approx: input.approx, source: "user" },
    });
  await replayItems(db, businessId, [masterProductId]);
}

/** Removes the item's factor for `unit`; 409 `unit_in_use` while confirmed bills still need it. */
export async function deleteItemUnit(
  db: Executor,
  businessId: string,
  masterProductId: string,
  unitRaw: string,
): Promise<void> {
  await lockItem(db, businessId, masterProductId);
  const unit = normalizeUnit(unitRaw);
  const gone = await db
    .delete(itemUnits)
    .where(and(eq(itemUnits.masterProductId, masterProductId), eq(itemUnits.unit, unit)))
    .returning({ id: itemUnits.id });
  if (gone.length === 0) throw notFound("item_unit");
  try {
    await replayItems(db, businessId, [masterProductId]);
  } catch (err) {
    if (err instanceof AppError && err.code === "unit_conversion_needed") {
      throw new AppError(
        "unit_in_use",
        409,
        `Confirmed bills count this item in ${unit}; the factor is still needed`,
        {},
        { units: [unit] },
      );
    }
    throw err;
  }
}

/**
 * Learns pack sizes from a confirmed purchase line that has a pack count and a quantity in a unit the
 * item converts from: 4 box and 150 kg of cucumber (counted in kg) gives box -> 37.5. Saved as
 * 'suggested' and approximate; a 'user' row is never replaced. A line counted by a size of its own (a
 * party spec or review choice that isn't the item's conversion) teaches nothing: the item's units apply
 * to every party.
 */
export async function learnPackSizes(
  db: Executor,
  businessId: string,
  lines: Array<{
    masterProductId: string | null;
    quantity: string;
    unit: string;
    packCount: string | null;
    packUnit: string | null;
    /** The factor the line was counted with. */
    stockFactor: string | null;
  }>,
): Promise<void> {
  for (const l of lines) {
    if (!l.masterProductId || !l.packUnit || l.packCount == null) continue;
    const packs = dec(l.packCount);
    const qty = dec(l.quantity);
    if (!packs.gt(0) || !qty.gt(0)) continue;
    const [prod] = await db
      .select({ standardUnit: masterProducts.standardUnit })
      .from(masterProducts)
      .where(
        and(eq(masterProducts.businessId, businessId), eq(masterProducts.id, l.masterProductId)),
      )
      .limit(1);
    if (!prod) continue;
    const packUnit = normalizeUnit(l.packUnit);
    if (packUnit === normalizeUnit(l.unit) || builtinFactor(packUnit, prod.standardUnit)) continue;
    const own = await ownUnits(db, l.masterProductId);
    if (own.some((r) => r.unit === packUnit && r.source === "user")) continue;
    const factor = stockFactor(
      l.unit,
      prod.standardUnit,
      own.filter((r) => r.unit !== packUnit),
    );
    if (!factor || (l.stockFactor !== null && fmt(factor, PER_UNIT_DP) !== l.stockFactor)) continue;
    const perUnit = fmt(qty.mul(factor).div(packs), PER_UNIT_DP);
    if (!dec(perUnit).gt(0)) continue;
    await db
      .insert(itemUnits)
      .values({
        id: newId(),
        businessId,
        masterProductId: l.masterProductId,
        unit: packUnit,
        perUnit,
        approx: true,
        source: "suggested",
      })
      .onConflictDoUpdate({
        target: [itemUnits.masterProductId, itemUnits.unit],
        set: { perUnit, approx: true },
        setWhere: eq(itemUnits.source, "suggested"),
      });
  }
}

// ---- what every unit change does -------------------------------------------------------------------

const tooSmall = () =>
  new AppError(
    "validation_failed",
    422,
    "That size rounds stock that was paid for down to zero, so its cost would be lost",
  );

/** Lines of bills not confirmed drop their factor: review works it out again in the new unit. */
export async function clearUnreviewedFactors(
  db: Executor,
  businessId: string,
  masterProductId: string,
): Promise<void> {
  await db
    .update(billLineItems)
    .set({ stockFactor: null, stockFactorSource: null })
    .where(
      and(
        eq(billLineItems.businessId, businessId),
        eq(billLineItems.masterProductId, masterProductId),
        inArray(
          billLineItems.billId,
          db
            .select({ id: bills.id })
            .from(bills)
            .where(and(eq(bills.businessId, businessId), ne(bills.status, "confirmed"))),
        ),
      ),
    );
}

/**
 * Rewrites manual movements and their lots in the new unit (`perOld` new units are in 1 old one), so a
 * replay needs nothing but the rows. A costed inflow keeps its total: value_delta is not touched.
 */
export async function convertManualMovements(
  db: Executor,
  businessId: string,
  masterProductId: string,
  perOld: Decimal,
): Promise<void> {
  const lots = await db
    .select({ id: stockLots.id, qty: stockLots.qty, baseUnitCost: stockLots.baseUnitCost })
    .from(inventoryTransactions)
    .innerJoin(stockLots, eq(inventoryTransactions.lotId, stockLots.id))
    .where(
      and(
        eq(inventoryTransactions.businessId, businessId),
        eq(inventoryTransactions.masterProductId, masterProductId),
        eq(stockLots.businessId, businessId),
        isNull(inventoryTransactions.billId),
      ),
    );
  for (const lot of lots) {
    const qty = fmt(dec(lot.qty).mul(perOld), 3);
    const baseUnitCost = unitCost(dec(lot.qty).mul(dec(lot.baseUnitCost)), qty);
    if (baseUnitCost === null) throw tooSmall();
    await db
      .update(stockLots)
      .set({ qty, baseUnitCost })
      .where(and(eq(stockLots.id, lot.id), eq(stockLots.businessId, businessId)));
  }
  await db
    .update(inventoryTransactions)
    .set({
      deltaWeight: sql`round(${inventoryTransactions.deltaWeight} * ${perOld.toFixed()}::numeric, 3)`,
    })
    .where(
      and(
        eq(inventoryTransactions.businessId, businessId),
        eq(inventoryTransactions.masterProductId, masterProductId),
        isNull(inventoryTransactions.billId),
      ),
    );
}

/** Replays an item in its new unit; refuses a change that leaves a paid purchase without its lot. */
export async function replayChangedUnit(
  db: Executor,
  businessId: string,
  masterProductId: string,
): Promise<void> {
  await replayItems(db, businessId, [masterProductId]);
  const [lost] = await db
    .select({ id: billLineItems.id })
    .from(billLineItems)
    .innerJoin(bills, eq(billLineItems.billId, bills.id))
    .leftJoin(
      stockLots,
      and(eq(stockLots.id, billLineItems.id), eq(stockLots.businessId, businessId)),
    )
    .where(
      and(
        eq(billLineItems.businessId, businessId),
        eq(billLineItems.masterProductId, masterProductId),
        eq(bills.businessId, businessId),
        eq(bills.status, "confirmed"),
        eq(bills.type, "purchase"),
        eq(billLineItems.lineKind, "goods"),
        gt(billLineItems.quantity, "0"),
        isNotNull(billLineItems.landedCost),
        isNull(stockLots.id),
      ),
    )
    .limit(1);
  if (lost) throw tooSmall();
}

/**
 * Changes the unit an item is counted in. Allowed when every movement converts to the new unit:
 * bill lines by the conversion rule, manual movements (stored in the old unit) through the old unit.
 * The item's own factors are re-expressed in the new unit, then the item is replayed. Otherwise 409
 * `unit_locked`, with `units` naming what can't be converted.
 */
export async function changeStandardUnit(
  db: Executor,
  businessId: string,
  masterProductId: string,
  unitRaw: string,
): Promise<void> {
  const prod = await lockItem(db, businessId, masterProductId);
  const from = prod.standardUnit;
  const to = normalizeUnit(unitRaw);
  if (to === from) return;

  const own = await ownUnits(db, masterProductId);
  const factors: ItemUnitFactor[] = own.map((r) => ({ unit: r.unit, perUnit: r.perUnit }));
  /** Old units in 1 new unit, when known. */
  const f = stockFactor(to, from, factors);
  const toNew = (u: string): Decimal | null => {
    const direct = builtinFactor(u, to);
    if (direct) return direct;
    const old = f ? stockFactor(u, from, factors) : null;
    return old && f ? old.div(f) : null;
  };

  const lineUnits = await db
    .selectDistinct({
      unit: billLineItems.unit,
      stored: sql<boolean>`${billLineItems.stockFactor} is not null and ${billLineItems.stockFactorSource} in ('customer', 'manual')`,
    })
    .from(billLineItems)
    .innerJoin(bills, eq(billLineItems.billId, bills.id))
    .where(
      and(
        eq(billLineItems.businessId, businessId),
        eq(billLineItems.masterProductId, masterProductId),
        eq(bills.status, "confirmed"),
      ),
    );
  const [manual] = await db
    .select({ id: inventoryTransactions.id })
    .from(inventoryTransactions)
    .where(
      and(
        eq(inventoryTransactions.masterProductId, masterProductId),
        isNull(inventoryTransactions.billId),
      ),
    )
    .limit(1);

  const stuck = new Set<string>();
  if (manual && !f) stuck.add(from);
  // A factor kept on a line (a party spec or review choice) is rescaled, which needs the old-to-new factor.
  // Between two units of one kind (kg and g) every line converts through the old unit.
  if (!builtinFactor(from, to)) {
    for (const { unit, stored } of lineUnits) {
      if (stored ? !f : !toNew(unit)) stuck.add(normalizeUnit(unit));
    }
  }
  if (stuck.size > 0) {
    const names = [...stuck].sort();
    throw new AppError(
      "unit_locked",
      409,
      `Can't count ${prod.displayName} in ${to}: no factor from ${names.join(", ")}`,
      {},
      { units: names },
    );
  }

  // Factors were "old units per 1 unit"; now they are "new units per 1 unit".
  await db.delete(itemUnits).where(eq(itemUnits.masterProductId, masterProductId));
  if (f) {
    const keep = own.filter((r) => r.unit !== to && !builtinFactor(r.unit, to));
    const rows = keep.map((r) => ({
      ...r,
      perUnit: fmt(dec(r.perUnit).div(f), PER_UNIT_DP),
    }));
    if (!builtinFactor(from, to)) {
      // The old unit becomes one of the item's units, as exact as the factor it came from.
      const source =
        own.find((r) => r.unit === to) ?? own.find((r) => builtinFactor(to, r.unit) !== null);
      rows.push({
        id: newId(),
        businessId,
        masterProductId,
        unit: from,
        perUnit: fmt(new Decimal(1).div(f), PER_UNIT_DP),
        approx: source?.approx ?? false,
        source: source?.source ?? "user",
        createdAt: new Date(),
      });
    }
    if (rows.length > 0) await db.insert(itemUnits).values(rows);
  }

  await db
    .update(masterProducts)
    .set({
      standardUnit: to,
      reorderLevel:
        prod.reorderLevel == null || !f ? prod.reorderLevel : fmt(dec(prod.reorderLevel).div(f), 3),
      updatedAt: new Date(),
    })
    .where(eq(masterProducts.id, masterProductId));

  await clearUnreviewedFactors(db, businessId, masterProductId);
  if (f) {
    // Kept factors were "old units per 1 line unit"; now "new units per 1 line unit".
    await db
      .update(billLineItems)
      .set({ stockFactor: sql`round(${billLineItems.stockFactor} / ${f.toFixed()}::numeric, 6)` })
      .where(
        and(
          eq(billLineItems.businessId, businessId),
          eq(billLineItems.masterProductId, masterProductId),
          inArray(billLineItems.stockFactorSource, [...STORED_SOURCES]),
          isNotNull(billLineItems.stockFactor),
        ),
      );
    // Manual movements are stored in the stock unit: converted by the factor the old unit now has.
    const perOld = builtinFactor(from, to) ?? dec(fmt(new Decimal(1).div(f), PER_UNIT_DP));
    await convertManualMovements(db, businessId, masterProductId, perOld);
  }

  await replayChangedUnit(db, businessId, masterProductId);
}
