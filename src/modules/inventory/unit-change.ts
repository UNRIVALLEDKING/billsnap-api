import type Decimal from "decimal.js";
import { and, asc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { Executor } from "../../platform/db/client";
import { AppError } from "../../platform/errors";
import { dec, fmt } from "../../shared/money";
import { billLineItems, bills } from "../bills/bills.schema";
import { movesStock, reviewLine, sizeToCheck } from "../bills/name-spec";
import { products, vendors } from "../catalog/catalog.schema";
import { normalizeProductName } from "../catalog/normalize";
import { loadPackSpecs, packSizeFor, savePackSpec } from "../catalog/pack-specs";
import { sizeFromName } from "../extraction/size-from-name";
import { inventoryTransactions, itemUnits, masterProducts } from "./inventory.schema";
import { loadItemUnits } from "./inventory.service";
import {
  changeStandardUnit,
  clearUnreviewedFactors,
  convertManualMovements,
  lockItem,
  readItem,
  replayChangedUnit,
} from "./item-units";
import {
  builtinFactor,
  confirmedLineFactor,
  type FactorSource,
  type ItemUnitFactor,
  isMeasureUnit,
  type LineFactorFound,
  normalizeUnit,
  type PackSpec,
  STORED_SOURCES,
  specFactor,
  takesSpec,
} from "./units";

/**
 * Counting an item in another unit, in either direction (docs/CUSTOMER_SPECS_PLAN.md B9, B10).
 *
 * Between two units of one kind (kg and g) everything converts and nothing is asked. Otherwise no factor
 * between the old and new unit holds for every party, so the item's own units are never used as one. A
 * line converts by a built-in factor, or by its SKU's size when that is said in the new unit's kind.
 * Every other line joins one question for its SKU (party + name + unit), as does a saved size with no
 * lines. A size worked out through the SKU's piece, or read from the name, is only offered as the answer.
 * An answer is saved on that SKU's lines and size only, unless the saved size already works in the new
 * unit. Manual movements get one answer of their own, which is saved nowhere else.
 */

const FACTOR_DP = 6;
const MAX_FACTOR = "100000000"; // numeric(14,6)

export type SizeAnswer = { qty: string; unit: string };

export type UnitChangeView = {
  from: string;
  to: string;
  groups: Array<{
    key: string;
    party_name: string;
    name: string;
    unit: string;
    line_count: number;
    qty: string;
    suggested: SizeAnswer | null;
  }>;
  manual: { entries: number; unit: string } | null;
  units_cleared: string[];
  reorder_level_cleared: boolean;
};

/** One SKU: party + name (the party's product) + line unit. */
type Group = {
  key: string;
  productId: string | null;
  partyName: string;
  /** The latest line's description, or the product's name for a saved size with no lines. */
  name: string;
  unit: string;
  /** The SKU's saved size for this unit. */
  size: PackSpec | null;
  /** Stock units in 1 line unit before the change, on the latest line. */
  oldFactor: Decimal | null;
  lineIds: string[];
  qty: Decimal;
  /** The answer becomes the SKU's size, not only these lines' factor. */
  savesSpec: boolean;
};

type Plan = {
  view: UnitChangeView;
  groups: Group[];
  /** Confirmed lines that need no answer, with their factor in the new unit; null: moves no stock. */
  settled: Array<{ id: string; resolved: LineFactorFound | null }>;
};

type ConfirmedLine = Awaited<ReturnType<typeof confirmedLines>>[number];

const invalid = (message: string) => new AppError("validation_failed", 422, message);

/** A size without its piece: what converts into another unit without anyone having to look again. */
const asSaid = (size: PackSpec): PackSpec => ({ ...size, eachQty: null, eachQtyUnit: null });

/** The item's lines on confirmed bills, in bill-date order. */
async function confirmedLines(db: Executor, businessId: string, id: string, lock: boolean) {
  const query = db
    .select({
      id: billLineItems.id,
      productId: billLineItems.productId,
      description: billLineItems.descriptionRaw,
      unit: billLineItems.unit,
      quantity: billLineItems.quantity,
      lineKind: billLineItems.lineKind,
      creditInStock: billLineItems.creditInStock,
      stockFactor: billLineItems.stockFactor,
      stockFactorSource: billLineItems.stockFactorSource,
      lineVendorId: billLineItems.vendorId,
      billVendorId: bills.vendorId,
      billVendorName: bills.vendorNameRaw,
      billType: bills.type,
    })
    .from(billLineItems)
    .innerJoin(bills, eq(billLineItems.billId, bills.id))
    .where(
      and(
        eq(billLineItems.businessId, businessId),
        eq(billLineItems.masterProductId, id),
        eq(bills.businessId, businessId),
        eq(bills.status, "confirmed"),
      ),
    )
    .orderBy(
      sql`coalesce(${bills.billDate}, (${bills.createdAt} at time zone 'Asia/Kolkata')::date)`,
      asc(bills.createdAt),
      asc(billLineItems.position),
      asc(billLineItems.id),
    );
  return lock ? query.for("update", { of: billLineItems }) : query;
}

/**
 * The live party products whose sizes belong to the item: mapped to it, or unmapped and on its lines.
 * A product mapped to another item keeps its sizes for that item.
 */
async function partyProducts(
  db: Executor,
  businessId: string,
  id: string,
  onLines: string[],
  lock: boolean,
) {
  const query = db
    .select({ id: products.id, vendorId: products.vendorId, displayName: products.displayName })
    .from(products)
    .where(
      and(
        eq(products.businessId, businessId),
        isNull(products.mergedIntoId),
        or(
          eq(products.masterProductId, id),
          onLines.length > 0
            ? and(isNull(products.masterProductId), inArray(products.id, onLines))
            : undefined,
        ),
      ),
    )
    .orderBy(asc(products.id));
  return lock ? query.for("update") : query;
}

/** A confirmed line's factor in the new unit when that needs no answer, else null. */
function settledFactor(
  line: ConfirmedLine,
  size: PackSpec | null,
  from: string,
  to: string,
  units: readonly ItemUnitFactor[],
): LineFactorFound | null {
  const { found } = reviewLine({
    description: line.description,
    lineUnit: line.unit,
    stockUnit: to,
    itemUnits: [],
    partySpec: size && asSaid(size),
    movesStock: true,
  });
  if (!found) return null;
  if (isMeasureUnit(line.unit) && found.source !== "customer") return found;

  if (line.stockFactor != null && STORED_SOURCES.has(line.stockFactorSource ?? "")) {
    // A kept choice carries over only when it is the SKU's present size, said in the old unit.
    if (found.source !== "customer" || !size) return null;
    const was = specFactor(size, from, units);
    return was && fmt(was, FACTOR_DP) === fmt(line.stockFactor, FACTOR_DP) ? found : null;
  }
  if (found.source === "customer") {
    // The SKU's size, unless this line's own name says another one.
    const named = sizeToCheck(line.description, line.unit);
    const per = named && builtinFactor(named.unit, to);
    if (named && per && fmt(dec(named.qty).mul(per), FACTOR_DP) !== fmt(found.factor, FACTOR_DP)) {
      return null;
    }
  }
  return found;
}

/**
 * What to offer as a group's answer: the SKU's own size through its piece (a kept size's older lines:
 * their own factor through it), else the size in the name.
 */
function suggestion(group: Group, from: string, to: string): SizeAnswer | null {
  const { size, oldFactor } = group;
  let own: Decimal | null = null;
  if (size && group.savesSpec) {
    own = specFactor(size, to, []);
  } else if (size && oldFactor) {
    own = specFactor({ ...size, packQty: oldFactor.toFixed(), packQtyUnit: from }, to, []);
  }
  if (own) {
    const qty = dec(fmt(own, FACTOR_DP));
    if (qty.gt(0)) return { qty: qty.toFixed(), unit: to };
  }
  const named = isMeasureUnit(group.unit) ? null : sizeFromName(group.name);
  return named && builtinFactor(named.unit, to) ? named : null;
}

/** What the change needs and does. Writes nothing; `lock` is for the change itself. */
async function planUnitChange(
  db: Executor,
  businessId: string,
  id: string,
  toRaw: string,
  lock: boolean,
): Promise<Plan> {
  const item = await (lock ? lockItem : readItem)(db, businessId, id);
  const from = normalizeUnit(item.standardUnit);
  const to = normalizeUnit(toRaw);
  const view: UnitChangeView = {
    from,
    to,
    groups: [],
    manual: null,
    units_cleared: [],
    reorder_level_cleared: false,
  };
  if (builtinFactor(from, to)) return { view, groups: [], settled: [] };

  const units = (await loadItemUnits(db, businessId, [id])).get(id) ?? [];
  const lines = await confirmedLines(db, businessId, id, lock);
  const onLines = [...new Set(lines.flatMap((l) => (l.productId ? [l.productId] : [])))];
  const owned = await partyProducts(db, businessId, id, onLines, lock);
  const sizes = await loadPackSpecs(
    db,
    businessId,
    owned.map((p) => p.id),
  );

  const vendorIds = new Set(owned.map((p) => p.vendorId));
  for (const l of lines) {
    const vendorId = l.lineVendorId ?? l.billVendorId;
    if (vendorId) vendorIds.add(vendorId);
  }
  const parties =
    vendorIds.size === 0
      ? []
      : await db
          .select({ id: vendors.id, name: vendors.displayName })
          .from(vendors)
          .where(and(eq(vendors.businessId, businessId), inArray(vendors.id, [...vendorIds])));
  const partyName = new Map(parties.map((v) => [v.id, v.name]));
  const ownedIds = new Set(owned.map((p) => p.id));

  const groups = new Map<string, Group>();
  const groupOf = (
    sku: Pick<Group, "productId" | "partyName" | "name" | "unit">,
    owner: string,
  ): Group => {
    // The item and both units are in the key, so an answer to another question is never taken.
    const key = new Bun.CryptoHasher("sha256")
      .update(JSON.stringify([id, from, to, owner, sku.unit]))
      .digest("hex")
      .slice(0, 32);
    let group = groups.get(key);
    if (!group) {
      const size = packSizeFor(sizes, sku.productId, sku.unit);
      // A size that is already said in the new unit's kind stays; any other is replaced by the answer.
      const stays = !!size && !!specFactor(asSaid(size), to, [])?.gt(0);
      const savesSpec = !!sku.productId && ownedIds.has(sku.productId) && !stays;
      group = { ...sku, key, size, savesSpec, oldFactor: null, lineIds: [], qty: dec("0") };
      groups.set(key, group);
    }
    return group;
  };

  const settled: Plan["settled"] = [];
  for (const line of lines) {
    const counts = movesStock(line) && (line.lineKind !== "credit" || line.billType === "purchase");
    if (!counts) {
      settled.push({ id: line.id, resolved: null });
      continue;
    }
    const size = packSizeFor(sizes, line.productId, line.unit);
    const resolved = settledFactor(line, size, from, to, units);
    if (resolved) {
      settled.push({ id: line.id, resolved });
      continue;
    }
    const vendorId = line.lineVendorId ?? line.billVendorId;
    const group = groupOf(
      {
        productId: line.productId,
        partyName: (vendorId ? partyName.get(vendorId) : null) ?? line.billVendorName ?? "",
        name: line.description,
        unit: normalizeUnit(line.unit),
      },
      line.productId ?? `${vendorId} ${normalizeProductName(line.description)}`,
    );
    // Lines come in bill-date order, so the latest one names the group.
    group.name = line.description;
    group.oldFactor = confirmedLineFactor(line, from, units, size)?.factor ?? null;
    group.lineIds.push(line.id);
    group.qty = group.qty.plus(dec(line.quantity));
  }

  for (const product of owned) {
    for (const size of sizes.get(product.id) ?? []) {
      if (!takesSpec(size.packUnit, to) || specFactor(asSaid(size), to, [])?.gt(0)) continue;
      groupOf(
        {
          productId: product.id,
          partyName: partyName.get(product.vendorId) ?? "",
          name: product.displayName,
          unit: size.packUnit,
        },
        product.id,
      );
    }
  }

  const sorted = [...groups.values()].sort(
    (a, b) =>
      a.partyName.localeCompare(b.partyName) ||
      a.name.localeCompare(b.name) ||
      a.unit.localeCompare(b.unit) ||
      a.key.localeCompare(b.key),
  );
  view.groups = sorted.map((g) => ({
    key: g.key,
    party_name: g.partyName,
    name: g.name,
    unit: g.unit,
    line_count: g.lineIds.length,
    qty: fmt(g.qty, 3),
    suggested: suggestion(g, from, to),
  }));

  const manual = await db
    .select({ id: inventoryTransactions.id })
    .from(inventoryTransactions)
    .where(
      and(
        eq(inventoryTransactions.businessId, businessId),
        eq(inventoryTransactions.masterProductId, id),
        isNull(inventoryTransactions.billId),
        ne(inventoryTransactions.deltaWeight, "0"),
      ),
    );
  if (manual.length > 0) view.manual = { entries: manual.length, unit: from };
  view.units_cleared = units.map((u) => u.unit);
  view.reorder_level_cleared = item.reorderLevel != null;
  return { view, groups: sorted, settled };
}

export async function previewUnitChange(
  db: Executor,
  businessId: string,
  id: string,
  to: string,
): Promise<UnitChangeView> {
  return (await planUnitChange(db, businessId, id, to, false)).view;
}

/**
 * All or nothing, inside the caller's transaction, which holds lockCatalog: the answers are checked
 * against a plan made now under row locks, every one before the first write, then lines, sizes and manual
 * movements are rewritten in the new unit and the item is replayed.
 */
export async function applyUnitChange(
  db: Executor,
  businessId: string,
  id: string,
  toRaw: string,
  answers: { sizes: Array<SizeAnswer & { key: string }>; manual: SizeAnswer | null },
): Promise<void> {
  const { view, groups, settled } = await planUnitChange(db, businessId, id, toRaw, true);
  const { from, to } = view;
  if (from === to) return; // a retry of a change already made

  const byKey = new Map(answers.sizes.map((s) => [s.key, s]));
  const keys = groups.filter((g) => !byKey.has(g.key)).map((g) => g.key);
  const manualMissing = view.manual !== null && !answers.manual;
  if (keys.length > 0 || manualMissing) {
    throw new AppError(
      "unit_change_incomplete",
      422,
      `Say a size for each row to count this item in ${to}; nothing was changed`,
      {},
      { keys, manual: manualMissing },
    );
  }
  const known = new Set(groups.map((g) => g.key));
  if (byKey.size !== answers.sizes.length || answers.sizes.some((s) => !known.has(s.key))) {
    throw invalid("sizes has a repeated or unknown key; preview the change again");
  }

  if (builtinFactor(from, to)) {
    await changeStandardUnit(db, businessId, id, to);
    return;
  }

  const inNewUnit = (size: SizeAnswer): Decimal => {
    const per = builtinFactor(size.unit, to);
    if (!per) throw invalid(`${size.unit} can't say a size in ${to}`);
    const factor = dec(size.qty).mul(per);
    if (!dec(fmt(factor, FACTOR_DP)).gt(0) || factor.gte(MAX_FACTOR)) {
      throw invalid(`${size.qty} ${size.unit} is out of range for a size in ${to}`);
    }
    return factor;
  };
  const answered = groups.map((group) => {
    const answer = byKey.get(group.key) as SizeAnswer;
    return { group, answer, factor: inNewUnit(answer) };
  });
  const perOld = view.manual && answers.manual ? inNewUnit(answers.manual) : null;

  await db
    .delete(itemUnits)
    .where(and(eq(itemUnits.businessId, businessId), eq(itemUnits.masterProductId, id)));
  await db
    .update(masterProducts)
    .set({ standardUnit: to, reorderLevel: null, updatedAt: new Date() })
    .where(and(eq(masterProducts.businessId, businessId), eq(masterProducts.id, id)));
  await clearUnreviewedFactors(db, businessId, id);

  const setFactor = async (
    lineIds: string[],
    factor: string | null,
    source: FactorSource | null,
  ) => {
    if (lineIds.length === 0) return;
    await db
      .update(billLineItems)
      .set({ stockFactor: factor, stockFactorSource: source })
      .where(and(eq(billLineItems.businessId, businessId), inArray(billLineItems.id, lineIds)));
  };
  for (const { id: lineId, resolved } of settled) {
    await setFactor(
      [lineId],
      resolved ? fmt(resolved.factor, FACTOR_DP) : null,
      resolved?.source ?? null,
    );
  }
  for (const { group, answer, factor } of answered) {
    await setFactor(group.lineIds, fmt(factor, FACTOR_DP), group.savesSpec ? "customer" : "manual");
    if (!group.savesSpec || !group.productId) continue;
    // The piece stays with the SKU: it is what the change back will suggest from.
    await savePackSpec(db, businessId, group.productId, {
      packUnit: group.unit,
      packQty: answer.qty,
      packQtyUnit: answer.unit,
      eachQty: group.size?.eachQty,
      eachQtyUnit: group.size?.eachQtyUnit,
    });
  }
  if (perOld) await convertManualMovements(db, businessId, id, perOld);
  await replayChangedUnit(db, businessId, id);
}
