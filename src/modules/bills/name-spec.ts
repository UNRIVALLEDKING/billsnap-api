import { dec, fmt } from "../../shared/money";
import { type NameSize, sizeFromName } from "../extraction/size-from-name";
import {
  builtinFactor,
  type ItemUnitFactor,
  isMeasureUnit,
  type LineFactorFound,
  lineStockFactor,
  normalizeUnit,
  type PackSpec,
  stockFactor,
} from "../inventory/units";

export type SuggestedSpec = { pack_unit: string; pack_qty: string; pack_qty_unit: string };

/** Whether a line moves stock: some quantity, and not a credit for goods that weren't in stock. */
export const movesStock = (l: {
  quantity: string;
  lineKind?: string | null | undefined;
  creditInStock?: boolean | null | undefined;
}): boolean => dec(l.quantity).gt(0) && !(l.lineKind === "credit" && l.creditInStock === false);

/** The size in a name that a line has to account for: none on a measure line, and never "1 piece". */
export function sizeToCheck(description: string, lineUnit: string): NameSize | null {
  if (isMeasureUnit(lineUnit)) return null;
  const size = sizeFromName(description);
  return !size || (size.unit === "pcs" && dec(size.qty).eq(1)) ? null : size;
}

/**
 * The decision for a line under review without an explicit factor (docs/CUSTOMER_SPECS_PLAN.md B9), shared
 * by the bill view and confirm/edit: the rule's factor, or a size check. The check only asks: it needs an
 * answer (`nameSize`, no factor) when the line moves stock, has no party spec, and the name's size differs
 * from the factor found, or can't be compared with it. Replay never uses this.
 */
export function reviewLine(input: {
  description: string;
  lineUnit: string;
  stockUnit: string;
  itemUnits: readonly ItemUnitFactor[];
  partySpec: PackSpec | null;
  movesStock: boolean;
}): { found: LineFactorFound | null; nameSize: NameSize | null } {
  const { lineUnit, stockUnit, itemUnits } = input;
  const found = lineStockFactor(lineUnit, stockUnit, itemUnits, input.partySpec);
  const asIs = { found, nameSize: null };
  if (!input.movesStock || found?.source === "customer") return asIs;
  const size = sizeToCheck(input.description, lineUnit);
  if (!size) return asIs;
  const per = stockFactor(size.unit, stockUnit, itemUnits);
  if (found && per && fmt(found.factor, 6) === fmt(dec(size.qty).mul(per), 6)) return asIs;
  return { found: null, nameSize: size };
}

/**
 * A pack size read from the item name (docs/CUSTOMER_SPECS_PLAN.md B7), offered only when the party has
 * no spec: the line unit neither equals nor converts built-in to the stock unit, and the name's size
 * is another kind than the line unit and converts to the stock unit (built-in or the item's own units).
 * Line pcs + "10 g" + stock kg -> 1 pcs = 10 g. Never applied by the server: the app sends the factor.
 */
export function nameSuggestion(input: {
  description: string;
  lineUnit: string | null | undefined;
  stockUnit: string;
  itemUnits: readonly ItemUnitFactor[];
  partySpec: PackSpec | null;
}): SuggestedSpec | null {
  if (input.partySpec) return null;
  const line = normalizeUnit(input.lineUnit);
  if (line === normalizeUnit(input.stockUnit) || builtinFactor(line, input.stockUnit)) return null;
  const size = sizeFromName(input.description);
  if (!size || builtinFactor(line, size.unit)) return null;
  if (!stockFactor(size.unit, input.stockUnit, input.itemUnits)) return null;
  return { pack_unit: line, pack_qty: size.qty, pack_qty_unit: size.unit };
}
