import Decimal from "decimal.js";
import { dec } from "../../shared/money";

export type UnitType = "weight" | "volume" | "count" | "unknown";

interface UnitDef {
  type: UnitType;
  /** Factor relative to base unit of the type (base: kg for weight, l for volume, pcs for count). */
  toBase: Decimal;
}

const U = (type: UnitType, factor: string | number): UnitDef => ({
  type,
  toBase: new Decimal(factor),
});

const UNIT_MAP: Record<string, UnitDef> = {
  // Weight (base: kg)
  kg: U("weight", "1"),
  kilogram: U("weight", "1"),
  kilograms: U("weight", "1"),
  kgs: U("weight", "1"),
  g: U("weight", "0.001"),
  gm: U("weight", "0.001"),
  gram: U("weight", "0.001"),
  grams: U("weight", "0.001"),
  mg: U("weight", "0.000001"),
  quintal: U("weight", "100"),
  qtl: U("weight", "100"),
  tonne: U("weight", "1000"),
  ton: U("weight", "1000"),
  t: U("weight", "1000"),
  lb: U("weight", "0.45359237"),
  pound: U("weight", "0.45359237"),
  oz: U("weight", "0.02834952"),

  // Volume (base: l)
  l: U("volume", "1"),
  ltr: U("volume", "1"),
  litre: U("volume", "1"),
  liter: U("volume", "1"),
  litres: U("volume", "1"),
  ml: U("volume", "0.001"),
  millilitre: U("volume", "0.001"),

  // Count (base: pcs)
  pcs: U("count", "1"),
  pc: U("count", "1"),
  piece: U("count", "1"),
  pieces: U("count", "1"),
  unit: U("count", "1"),
  units: U("count", "1"),
  nos: U("count", "1"),
  no: U("count", "1"),
  box: U("count", "1"),
  boxes: U("count", "1"),
  pkt: U("count", "1"),
  packet: U("count", "1"),
  packets: U("count", "1"),
  pack: U("count", "1"),
  dozen: U("count", "12"),
  dz: U("count", "12"),
};

export function normalizeUnit(raw: string | null | undefined): string {
  if (!raw) return "pcs";
  const cleaned = raw.trim().toLowerCase();
  return cleaned;
}

// Units can be typed by hand, so a name like "constructor" must not find the object's own members.
const unitDef = (unit: string): UnitDef | undefined =>
  Object.hasOwn(UNIT_MAP, unit) ? UNIT_MAP[unit] : undefined;

export function getUnitType(unitStr: string): UnitType {
  const u = normalizeUnit(unitStr);
  return unitDef(u)?.type ?? "unknown";
}

/** Weight or volume (docs/CUSTOMER_SPECS_PLAN.md B9). */
export function isMeasureUnit(unit: string | null | undefined): boolean {
  const type = getUnitType(normalizeUnit(unit));
  return type === "weight" || type === "volume";
}

/**
 * Converts a quantity from one unit to target unit.
 * If units are of the same type (e.g. grams -> kg), exact decimal conversion is performed.
 * If units are of different or unknown types, the quantity is returned as-is.
 * Not for stock: stock goes through stockFactor below, which never passes a number through.
 */
export function convertUnit(
  quantity: string | Decimal,
  fromUnitRaw: string | null | undefined,
  toUnitRaw: string | null | undefined,
): Decimal {
  const q = typeof quantity === "string" ? dec(quantity) : quantity;
  const from = normalizeUnit(fromUnitRaw);
  const to = normalizeUnit(toUnitRaw);

  if (from === to) return q;

  const defFrom = unitDef(from);
  const defTo = unitDef(to);

  if (!defFrom || !defTo || defFrom.type !== defTo.type) {
    // Incompatible or custom unit: cannot convert automatically, return as-is
    return q;
  }

  // Convert: value * fromFactor / toFactor
  const inBase = q.mul(defFrom.toBase);
  const inTarget = inBase.div(defTo.toBase);

  // Round to 3 decimal places for quantities/weights
  return inTarget.toDecimalPlaces(3, Decimal.ROUND_HALF_UP);
}

// ---- Stock conversion rule (docs/BILL_ACCURACY_PLAN.md section 3) ---------------------------------------

/** Units that name a container: their size depends on the item, so no built-in factor applies. */
const CONTAINERS = new Set(["box", "boxes", "pkt", "packet", "packets", "pack"]);

/**
 * Built-in factor, how many `to` are in 1 `from`, for two units of one kind (kg and g, l and ml, pcs
 * and dozen). Null when the kinds differ, a unit is unknown, or either is a container.
 */
export function builtinFactor(
  fromRaw: string | null | undefined,
  toRaw: string | null | undefined,
): Decimal | null {
  const from = normalizeUnit(fromRaw);
  const to = normalizeUnit(toRaw);
  if (from === to) return new Decimal(1);
  const a = unitDef(from);
  const b = unitDef(to);
  if (!a || !b || a.type !== b.type || CONTAINERS.has(from) || CONTAINERS.has(to)) return null;
  return a.toBase.div(b.toBase);
}

/** An item's own unit: `perUnit` stock units are in 1 `unit` (an item_units row). */
export type ItemUnitFactor = { unit: string; perUnit: string };

/**
 * How many stock units are in 1 `from`, or null when unknown (the caller must ask, never pass the
 * number through):
 * 1. same unit -> 1; 2. same kind -> built-in factor; 3. the item's own row for that unit;
 * 4. one built-in step to an own row (500 g of an item counted in pcs, with 1 kg ~ 5 pcs).
 */
export function stockFactor(
  fromRaw: string | null | undefined,
  stockUnit: string,
  itemUnits: readonly ItemUnitFactor[],
): Decimal | null {
  const builtin = builtinFactor(fromRaw, stockUnit);
  if (builtin) return builtin;
  const from = normalizeUnit(fromRaw);
  const own = itemUnits.find((u) => normalizeUnit(u.unit) === from);
  if (own) return dec(own.perUnit);
  for (const u of itemUnits) {
    const hop = builtinFactor(from, u.unit);
    if (hop) return hop.mul(dec(u.perUnit));
  }
  return null;
}

// ---- Line conversion with party pack specs (docs/CUSTOMER_SPECS_PLAN.md B7, B9) -----------------------

/**
 * A SKU's size for one line unit: 1 `packUnit` holds `packQty` `packQtyUnit` (1 box = 0.2 kg), and 1 piece
 * of it is `eachQty` `eachQtyUnit` (B10), for when the size and the stock unit are different kinds.
 */
export type PackSpec = {
  packUnit: string;
  packQty: string;
  packQtyUnit: string;
  eachQty?: string | null | undefined;
  eachQtyUnit?: string | null | undefined;
};

/**
 * Where a line's stock factor came from: same unit, built-in, the party's pack spec ("customer", for
 * customers and vendors alike), the item's own units, or chosen on review for one bill ("manual").
 */
export type FactorSource = "same" | "builtin" | "customer" | "item" | "manual";

/**
 * Sources replay keeps as stored: a party spec or a review choice belongs to the bill, so later spec
 * edits never rewrite it. Same, built-in and item factors are recomputed, so editing an item's own
 * unit re-counts the stock received in it (docs/BILL_ACCURACY_PLAN.md section 3).
 */
export const STORED_SOURCES: ReadonlySet<string> = new Set<FactorSource>(["customer", "manual"]);

export type LineFactorFound = { factor: Decimal; source: FactorSource };

/**
 * Stock units in 1 pack of `spec` (docs/CUSTOMER_SPECS_PLAN.md B10): built-in; else through the SKU's
 * piece (6 pcs of 200 g is 1.2 kg, 2 kg of 250 g pieces is 8 pcs); else by the item's own units. Null
 * when none converts.
 */
export function specFactor(
  spec: PackSpec,
  stockUnit: string,
  itemUnits: readonly ItemUnitFactor[],
): Decimal | null {
  const qty = dec(spec.packQty);
  const { packQtyUnit: unit, eachQty, eachQtyUnit } = spec;
  const direct = builtinFactor(unit, stockUnit);
  if (direct) return qty.mul(direct);
  if (eachQty && eachQtyUnit && dec(eachQty).gt(0)) {
    const pieces = builtinFactor(unit, "pcs");
    const eachInStock = builtinFactor(eachQtyUnit, stockUnit);
    if (pieces && eachInStock) return qty.mul(pieces).mul(dec(eachQty)).mul(eachInStock);
    const inEachUnit = builtinFactor(unit, eachQtyUnit);
    const pieceInStock = builtinFactor("pcs", stockUnit);
    if (inEachUnit && pieceInStock) return qty.mul(inEachUnit).div(dec(eachQty)).mul(pieceInStock);
  }
  const inner = stockFactor(unit, stockUnit, itemUnits);
  return inner ? qty.mul(inner) : null;
}

/** Why a piece size can't be used, or null: it needs both parts, and a unit other than pieces. */
export function eachProblem(
  eachQty: string | null | undefined,
  eachQtyUnit: string | null | undefined,
): string | null {
  if ((eachQty == null) !== (eachQtyUnit == null)) return "each_qty and each_qty_unit go together";
  if (eachQtyUnit != null && builtinFactor(eachQtyUnit, "pcs")) {
    return "each_qty_unit is the size of 1 piece, so it can't be pieces";
  }
  return null;
}

/**
 * Why a size can't be saved, or null. Any unit takes one, also in itself (1 pcs = 6 pcs), except a measure
 * that converts built-in to the stock unit. A measure said in its own kind is only valid as that same
 * amount with a piece size (1 kg = 1 kg, 1 piece = 250 g, on an item in pcs).
 */
export function sizeProblem(spec: PackSpec, stockUnit: string | null): string | null {
  const piece = eachProblem(spec.eachQty, spec.eachQtyUnit);
  if (piece) return piece;
  const unit = normalizeUnit(spec.packUnit);
  const fixed = `1 ${unit} has a fixed size; it can't take a pack size`;
  if (stockUnit !== null && !takesSpec(unit, stockUnit)) return fixed;
  if (takesSpec(unit, spec.packQtyUnit)) return null;
  const always = builtinFactor(unit, spec.packQtyUnit);
  const itself = always !== null && dec(spec.packQty).minus(always).abs().lte("0.000001");
  return itself && spec.eachQty != null ? null : fixed;
}

/**
 * Whether 1 `unit` can be given a size in `inUnit`: a measure can't when the two already convert (1 g is
 * always 0.001 kg), so a kg line takes a party spec on an item counted in pcs but not on one in g.
 */
export function takesSpec(unit: string, inUnit: string): boolean {
  return !(isMeasureUnit(unit) && builtinFactor(unit, inUnit));
}

/**
 * The stock factor of a line being reviewed or confirmed, in order (B9): 1. a measure by its built-in
 * factor; 2. the line's party product spec when its pack unit is the line unit; 3. same unit; 4. built-in;
 * 5. the item's own units. Null when unknown, and when the party's spec can't convert but 3 or 4 would
 * count 1 to 1 against it. For lines already confirmed use confirmedLineFactor.
 */
export function lineStockFactor(
  fromRaw: string | null | undefined,
  stockUnit: string,
  itemUnits: readonly ItemUnitFactor[],
  spec: PackSpec | null,
): LineFactorFound | null {
  const from = normalizeUnit(fromRaw);
  const builtin = builtinFactor(from, stockUnit);
  const standard: LineFactorFound | null = builtin
    ? { factor: builtin, source: from === normalizeUnit(stockUnit) ? "same" : "builtin" }
    : null;
  if (spec && normalizeUnit(spec.packUnit) === from && takesSpec(from, stockUnit)) {
    const f = specFactor(spec, stockUnit, itemUnits);
    if (f?.gt(0)) return { factor: f, source: "customer" };
    // "1 pcs = 200 g" on an item in pcs with no weight: 1 to 1 would contradict the party's size.
    if (standard) return null;
  }
  if (standard) return standard;
  const own = stockFactor(from, stockUnit, itemUnits);
  return own ? { factor: own, source: "item" } : null;
}

/**
 * The stock factor of a confirmed line, as replay counts it. Nothing decided on review is applied again:
 * - a party spec or review choice stored on the line is kept as it was confirmed;
 * - a same, built-in or item factor follows today's item units, never a spec saved later;
 * - a line confirmed before factors were stored keeps the order it was confirmed under (B7): same and
 *   built-in before the party's spec.
 */
export function confirmedLineFactor(
  line: { unit: string; stockFactor: string | null; stockFactorSource: string | null },
  stockUnit: string,
  itemUnits: readonly ItemUnitFactor[],
  spec: PackSpec | null,
): LineFactorFound | null {
  const { unit, stockFactor: stored, stockFactorSource: source } = line;
  if (stored != null && source && STORED_SOURCES.has(source)) {
    return { factor: dec(stored), source: source as FactorSource };
  }
  const specCounts = source == null && !builtinFactor(unit, stockUnit);
  return lineStockFactor(unit, stockUnit, itemUnits, specCounts ? spec : null);
}
