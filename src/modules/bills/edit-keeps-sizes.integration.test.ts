// PUT /v1/bills/:id keeps the stock factor and source of a line nobody changed, whatever the client
// resends (docs/CUSTOMER_SPECS_PLAN.md B9, B10). Real Postgres (compose stack), through the routes; every
// test has its own items and parties.
import { beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { testDatabase, testStorage } from "../../../test/setup";
import { createApp } from "../../app";
import type { Database } from "../../platform/db/client";
import { createLogger } from "../../platform/logger";
import { Metrics } from "../../platform/metrics";
import type { Queue } from "../../platform/queue";
import { newId } from "../../shared/ids";
import { signToken } from "../auth/tokens";
import { businesses, memberships, users } from "../businesses/businesses.schema";
import { createMasterProduct } from "../inventory/inventory.service";
import { billLineItems, bills } from "./bills.schema";

const SECRET = "t".repeat(40);
const dummyQueue: Queue = {
  async start() {},
  async stop() {},
  async send() {
    return "job-id";
  },
  async schedule() {},
  async work() {},
};

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field
type Json = any;
type Who = { businessId: string; userId: string; headers: Record<string, string> };

let database: Database;
let app: ReturnType<typeof createApp>;
let me: Who;
let other: Who;

async function tenant(name: string): Promise<Who> {
  const userId = newId();
  const businessId = newId();
  await database.db.insert(users).values({ id: userId, name, email: `edit-${userId}@test.local` });
  await database.db.insert(businesses).values({ id: businessId, name, createdBy: userId });
  await database.db.insert(memberships).values({ businessId, userId, role: "owner" });
  const headers = {
    authorization: `Bearer ${await signToken(SECRET, userId, "access")}`,
    "x-business-id": businessId,
    "content-type": "application/json",
  };
  return { businessId, userId, headers };
}

beforeAll(async () => {
  database = await testDatabase();
  const storage = await testStorage();
  app = createApp({
    logger: createLogger({ level: "silent" }),
    state: { shuttingDown: false },
    db: database,
    metrics: new Metrics(),
    demo: { email: "demo@billdrop.app", password: "Demo@1234", jwtSecret: SECRET },
    data: { database, storage, queue: dummyQueue },
  });
  me = await tenant("Edit Keeps Traders");
  other = await tenant("Edit Other Traders");
});

// ---- helpers -----------------------------------------------------------------------------------------

async function call(method: string, path: string, payload?: unknown, who: Who = me) {
  const res = await app.request(path, {
    method,
    headers: who.headers,
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as Json };
}

const item = async (unit: string, who: Who = me) =>
  (
    await createMasterProduct(database.db, {
      businessId: who.businessId,
      displayName: `Corn ${newId()}`,
      standardUnit: unit,
    })
  ).id;
const itemPath = (id: string) => `/v1/inventory/master-products/${id}`;
const getItem = async (id: string) => (await call("GET", itemPath(id))).body.master_product;
const stock = async (id: string) => (await getItem(id)).current_stock_weight;
const setUnit = async (id: string, unit: string, perUnit: string) => {
  const res = await call("PUT", `${itemPath(id)}/units/${encodeURIComponent(unit)}`, {
    per_unit: perUnit,
  });
  expect(res.status).toBe(200);
};
const setSpec = async (productId: string, unit: string, qty: string, qtyUnit: string) => {
  const res = await call("PUT", `/v1/products/${productId}/spec`, {
    pack_unit: unit,
    pack_qty: qty,
    pack_qty_unit: qtyUnit,
  });
  expect(res.status).toBe(200);
};

type Party = { name: string; id?: string };
const party = (name: string): Party => ({ name: `${name} ${newId()}` });

type Line = {
  item: string | null;
  qty: string;
  unit: string;
  desc?: string;
  rate?: string;
  productId?: string | null;
  lineId?: string;
  factor?: string;
  save?: boolean;
  packQty?: string;
  qtyUnit?: string;
  stockUnit?: string;
  packs?: string;
  credit?: boolean;
  inStock?: boolean;
};

const body = (type: "purchase" | "sale", who: Party, lines: Line[], date = "2026-11-10") => ({
  type,
  vendor_id: who.id ?? null,
  vendor_name: who.name,
  invoice_number: `E-${newId().slice(-8)}`,
  bill_date: date,
  lines: lines.map((l) => ({
    description: l.desc ?? "Corn",
    product_id: l.productId ?? null,
    master_product_id: l.item,
    quantity: l.qty,
    unit: l.unit,
    rate: l.rate ?? "50",
    discount: "0",
    printed_amount: null,
    hsn_sac: null,
    gst_rate: null,
    cgst: "0",
    sgst: "0",
    igst: "0",
    cess: "0",
    flags: [],
    ...(l.lineId ? { line_id: l.lineId } : {}),
    ...(l.factor ? { stock_factor: l.factor } : {}),
    ...(l.save !== undefined ? { save_spec: l.save } : {}),
    ...(l.packQty ? { pack_qty: l.packQty } : {}),
    ...(l.qtyUnit ? { pack_qty_unit: l.qtyUnit } : {}),
    ...(l.stockUnit ? { stock_unit: l.stockUnit } : {}),
    ...(l.packs ? { pack_count: l.packs, pack_unit: "box" } : {}),
    ...(l.credit ? { line_kind: "credit", credit_in_stock: l.inStock ?? true } : {}),
  })),
  charges: [],
});

async function confirm(type: "purchase" | "sale", who: Party, lines: Line[], date?: string) {
  const id = newId();
  await database.db.insert(bills).values({
    id,
    businessId: me.businessId,
    clientRef: newId(),
    type,
    status: "needs_review",
    source: "camera",
    uploadedBy: me.userId,
    droppedAt: new Date(),
  });
  return { id, ...(await call("POST", `/v1/bills/${id}/confirm`, body(type, who, lines, date))) };
}

async function book(type: "purchase" | "sale", who: Party, lines: Line[], date?: string) {
  const res = await confirm(type, who, lines, date);
  expect(res.body.code).toBeUndefined();
  expect(res.status).toBe(200);
  who.id = res.body.vendor_id;
  return res.body;
}

const getBill = async (id: string) => (await call("GET", `/v1/bills/${id}`)).body;

/** The lines as the app sends them back from the bill view; `lineId: false` is an older app. */
function asShown(bill: Json, opts: { lineId: boolean } = { lineId: true }): Line[] {
  return bill.lines.map(
    (l: Json): Line => ({
      item: l.master_product_id,
      productId: l.product_id,
      desc: l.description,
      qty: l.quantity,
      unit: l.unit,
      rate: l.rate,
      ...(opts.lineId ? { lineId: l.id } : {}),
      ...(l.pack_count ? { packs: l.pack_count } : {}),
      ...(l.line_kind === "credit" ? { credit: true, inStock: l.credit_in_stock } : {}),
    }),
  );
}

const put = (bill: Json, lines: Line[], who?: Party) =>
  call(
    "PUT",
    `/v1/bills/${bill.id}`,
    body(
      bill.type,
      who ?? { name: bill.vendor_name, id: bill.vendor_id },
      lines,
      bill.bill_date as string,
    ),
  );

async function edit(bill: Json, lines: Line[], who?: Party) {
  const res = await put(bill, lines, who);
  expect(res.body.code).toBeUndefined();
  expect(res.status).toBe(200);
  return res.body;
}

const sized = (bill: Json) =>
  bill.lines.map((l: Json) => [l.stock_factor, l.stock_factor_source, l.stock_qty]);

/** 20 box to Flipkart at 200 g (4 kg), then the party's size becomes 250 g. */
async function resized() {
  const id = await item("kg");
  const who = party("Flipkart");
  const bill = await book("sale", who, [
    { item: id, qty: "20", unit: "box", factor: "0.2", save: true, qtyUnit: "g" },
  ]);
  await setSpec(bill.lines[0].product_id, "box", "250", "g");
  return { id, who, bill };
}

// ---- untouched ---------------------------------------------------------------------------------------

describe("edit keeps an untouched line's size", () => {
  for (const lineId of [true, false]) {
    const how = lineId ? "with line_id" : "without line_id";

    test(`after the party's size changed it stays 4 kg and customer, ${how}`, async () => {
      const { id, bill } = await resized();
      let view = bill;
      for (const change of [
        {},
        // An older app resends what the view showed.
        { factor: "0.2", save: false },
        // Nothing but the product says which item it is.
        { item: null },
        // The name as another normalized spelling.
        { desc: "  CORN. " },
      ]) {
        const [shown] = asShown(view, { lineId });
        view = await edit(view, [{ ...(shown as Line), ...change }]);
        expect(sized(view)).toEqual([["0.2", "customer", "4.000"]]);
        expect(await stock(id)).toBe("-4.000");
      }
    });

    test(`a new quantity or rate keeps the size, ${how}`, async () => {
      const { id, bill } = await resized();
      const [line] = asShown(bill, { lineId });
      const after = await edit(bill, [{ ...(line as Line), qty: "30", rate: "75" }]);
      expect(sized(after)).toEqual([["0.2", "customer", "6.000"]]);
      expect(await stock(id)).toBe("-6.000");
    });

    test(`same, built-in and item keep their source and still follow item units, ${how}`, async () => {
      const id = await item("pcs");
      await setUnit(id, "box", "12");
      const bill = await book("sale", party("Counted"), [
        { item: id, qty: "150", unit: "pcs", desc: "Sweet Corn Peeled - 200 g", factor: "1" },
        { item: id, qty: "2", unit: "dozen" },
        { item: id, qty: "3", unit: "box", desc: "Corn box" },
      ]);
      // "same" as it was stored before the size check existed.
      await database.db
        .update(billLineItems)
        .set({ stockFactorSource: "same" })
        .where(eq(billLineItems.id, bill.lines[0].id));
      // Sizes saved later that would win if the lines were judged today.
      await setSpec(bill.lines[0].product_id, "pcs", "6", "pcs");
      await setSpec(bill.lines[1].product_id, "dozen", "10", "pcs");
      await setSpec(bill.lines[2].product_id, "box", "20", "pcs");

      const kept = [
        ["1", "same", "150.000"],
        ["12", "builtin", "24.000"],
        ["12", "item", "36.000"],
      ];
      const after = await edit(bill, asShown(bill, { lineId }));
      expect(sized(after)).toEqual(kept);
      const resent = asShown(after, { lineId }).map((l, i) => ({
        ...l,
        factor: after.lines[i].stock_factor,
        save: false,
      }));
      expect(sized(await edit(after, resent))).toEqual(kept);
      expect(await stock(id)).toBe("-210.000");

      await setUnit(id, "box", "15");
      expect(sized(await getBill(bill.id))[2]).toEqual(["15", "item", "45.000"]);
      expect(await stock(id)).toBe("-219.000");
    });

    test(`an only-this-bill size stays manual and isn't asked again, ${how}`, async () => {
      const id = await item("pcs");
      const bill = await book("sale", party("Once"), [
        { item: id, qty: "150", unit: "pcs", desc: "Sweet Corn Peeled - 200 g", factor: "2" },
      ]);
      const after = await edit(bill, asShown(bill, { lineId }));
      expect(sized(after)).toEqual([["2", "manual", "300.000"]]);
      expect(after.lines[0].size_check).toBe(false);
    });

    test(`lines from before stored factors keep what replay gave them, ${how}`, async () => {
      const id = await item("kg");
      await setUnit(id, "crate", "5");
      const who = party("Old");
      const bill = await book("sale", who, [
        { item: id, qty: "10", unit: "box", factor: "0.2", save: true, qtyUnit: "g" },
        { item: id, qty: "2", unit: "crate", desc: "Corn crate" },
      ]);
      await database.db
        .update(billLineItems)
        .set({ stockFactor: null, stockFactorSource: null })
        .where(inArray(billLineItems.id, [bill.lines[0].id, bill.lines[1].id]));
      // The same request gives that SKU and unit a new size on another line.
      const added = {
        item: id,
        qty: "1",
        unit: "box",
        desc: "Corn",
        factor: "0.5",
        save: true,
        qtyUnit: "g",
      };
      const shown = asShown(await getBill(bill.id), { lineId });
      const lines = lineId ? [...shown, added] : shown;
      const after = await edit(bill, lines);
      expect(sized(after).slice(0, 2)).toEqual([
        ["0.2", "customer", "2.000"],
        ["5", "item", "10.000"],
      ]);
      expect(await stock(id)).toBe(lineId ? "-12.500" : "-12.000");
    });
  }

  test("two lines of one name keep their own sizes by line_id", async () => {
    const id = await item("kg");
    const who = party("Two sizes");
    const bill = await book("sale", who, [
      { item: id, qty: "1", unit: "box", factor: "2" },
      { item: id, qty: "1", unit: "box", factor: "3" },
    ]);
    await setSpec(bill.lines[0].product_id, "box", "9", "kg");

    const swapped = await edit(bill, asShown(bill).reverse());
    expect(sized(swapped)).toEqual([
      ["3", "manual", "3.000"],
      ["2", "manual", "2.000"],
    ]);
    // Without ids neither is known, so both are judged afresh.
    const guessed = await edit(swapped, asShown(swapped, { lineId: false }));
    expect(sized(guessed)).toEqual([
      ["9", "customer", "9.000"],
      ["9", "customer", "9.000"],
    ]);
  });

  test("the same edit sent again after a lost response keeps each line's size", async () => {
    const id = await item("kg");
    const bill = await book("sale", party("Retried"), [
      { item: id, qty: "1", unit: "box", factor: "2" },
      { item: id, qty: "1", unit: "box", factor: "3" },
    ]);
    await setSpec(bill.lines[0].product_id, "box", "9", "kg");
    const sent = asShown(bill).reverse();
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(sized(await edit(bill, sent))).toEqual([
        ["3", "manual", "3.000"],
        ["2", "manual", "2.000"],
      ]);
    }
    expect(await stock(id)).toBe("-5.000");
  });

  test("a line added under the same name doesn't take the stored size", async () => {
    const { id, bill } = await resized();
    const after = await edit(bill, [...asShown(bill), { item: id, qty: "4", unit: "box" }]);
    expect(sized(after)).toEqual([
      ["0.2", "customer", "4.000"],
      ["0.25", "customer", "1.000"],
    ]);
  });

  test("a line_id that isn't this bill's is ignored", async () => {
    const { id, who, bill } = await resized();
    const elsewhere = await book("sale", who, [{ item: id, qty: "1", unit: "box", factor: "7" }]);
    let current = bill;
    for (const lineId of [elsewhere.lines[0].id, newId(), "local-1"]) {
      current = await edit(current, [{ ...(asShown(current)[0] as Line), lineId }]);
      expect(sized(current)).toEqual([["0.2", "customer", "4.000"]]);
    }

    // Nor can it lend its size to a line with no counterpart here.
    const crate = {
      item: id,
      qty: "1",
      unit: "crate",
      desc: "Corn",
      lineId: elsewhere.lines[0].id,
    };
    const res = await put(current, [...asShown(current), crate]);
    expect([res.status, res.body.lines[0].index]).toEqual([422, 1]);
    const box = { ...crate, unit: "box" };
    const borrowed = await edit(current, [...asShown(current), box]);
    expect(sized(borrowed)[1]).toEqual(["0.25", "customer", "0.250"]);

    const theirs = await call("PUT", `/v1/bills/${bill.id}`, body("sale", who, [box]), other);
    expect(theirs.status).toBe(404);
  });

  test("confirm ignores line_id", async () => {
    const { id, who, bill } = await resized();
    const next = await book("sale", who, [
      { item: id, qty: "20", unit: "box", lineId: bill.lines[0].id },
    ]);
    expect(sized(next)).toEqual([["0.25", "customer", "5.000"]]);
  });

  test("an untouched older purchase doesn't teach its pack size again", async () => {
    const id = await item("kg");
    const farm = party("Farm");
    const bought = (qty: string, date: string) =>
      book("purchase", farm, [{ item: id, qty, unit: "kg", packs: "4" }], date);
    const older = await bought("150", "2026-11-01");
    await bought("160", "2026-11-02");
    await book("sale", party("Boxes"), [{ item: id, qty: "1", unit: "box" }], "2026-11-03");
    expect(await stock(id)).toBe("270.000");

    await edit(older, asShown(older));
    expect((await getItem(id)).units[0].per_unit).toBe("40");
    expect(await stock(id)).toBe("270.000");
  });
});

// ---- changed -----------------------------------------------------------------------------------------

describe("edit judges a changed line afresh", () => {
  for (const lineId of [true, false]) {
    const how = lineId ? "with line_id" : "without line_id";

    test(`another party, ${how}`, async () => {
      const { id, bill } = await resized();
      const res = await put(bill, asShown(bill, { lineId }), party("Zepto"));
      expect([res.status, res.body.lines[0].reason]).toEqual([422, "no_factor"]);
      expect(await stock(id)).toBe("-4.000");
    });

    test(`another name, ${how}`, async () => {
      const { bill } = await resized();
      const [line] = asShown(bill, { lineId });
      const res = await put(bill, [{ ...(line as Line), desc: "Baby corn - 100 g" }]);
      expect([res.status, res.body.lines[0].reason]).toEqual([422, "size_in_name"]);
    });

    test(`another unit, ${how}`, async () => {
      const { id, bill } = await resized();
      await setUnit(id, "crate", "8");
      const [line] = asShown(bill, { lineId });
      const after = await edit(bill, [{ ...(line as Line), unit: "crate" }]);
      expect(sized(after)).toEqual([["8", "item", "160.000"]]);
    });

    test(`another item, ${how}`, async () => {
      const { id, bill } = await resized();
      const instead = await item("kg");
      const [line] = asShown(bill, { lineId });
      const after = await edit(bill, [{ ...(line as Line), item: instead }]);
      expect(sized(after)).toEqual([["0.25", "customer", "5.000"]]);
      expect([await stock(id), await stock(instead)]).toEqual(["0.000", "-5.000"]);
    });
  }

  test("an explicit new size wins", async () => {
    const { bill } = await resized();
    const line = (b: Json) => asShown(b)[0] as Line;
    const manual = await edit(bill, [{ ...line(bill), factor: "0.3" }]);
    expect(sized(manual)).toEqual([["0.3", "manual", "6.000"]]);
    const typed = await edit(manual, [{ ...line(manual), packQty: "400", qtyUnit: "g" }]);
    expect(sized(typed)).toEqual([["0.4", "manual", "8.000"]]);
    const saved = await edit(typed, [
      { ...line(typed), factor: "0.4", save: true, packQty: "400", qtyUnit: "g" },
    ]);
    expect(sized(saved)).toEqual([["0.4", "customer", "8.000"]]);
    expect(saved.lines[0].suggested_spec).toMatchObject({ pack_qty: "400", pack_qty_unit: "g" });
  });

  test("a line that starts to move stock is still asked", async () => {
    const id = await item("pcs");
    const line = { item: id, unit: "pcs", desc: "Sweet Corn Peeled - 200 g" };
    const empty = await book("sale", party("Empty"), [{ ...line, qty: "0" }]);
    const res = await put(empty, [{ ...(asShown(empty)[0] as Line), qty: "150" }]);
    expect([res.status, res.body.lines[0].reason]).toEqual([422, "size_in_name"]);
  });
});

// ---- item unit change --------------------------------------------------------------------------------

describe("edit after the item's unit changed", () => {
  test("kg to g: the rescaled size is kept and a stale stock_unit doesn't block it", async () => {
    const { id, bill } = await resized();
    expect((await call("PATCH", itemPath(id), { standard_unit: "g" })).status).toBe(200);
    const now = await getBill(bill.id);
    const line = asShown(now)[0] as Line;
    const kept = await edit(now, [{ ...line, rate: "60", stockUnit: "kg" }]);
    expect(sized(kept)).toEqual([["200", "customer", "4000.000"]]);

    const equal = await edit(kept, [
      { ...(asShown(kept)[0] as Line), factor: "200", save: false, stockUnit: "kg" },
    ]);
    expect(sized(equal)).toEqual([["200", "customer", "4000.000"]]);
    // A factor that would really be used is still guarded.
    const stale = await put(equal, [
      { ...(asShown(equal)[0] as Line), factor: "0.3", stockUnit: "kg" },
    ]);
    expect([stale.status, stale.body.code]).toEqual([409, "stock_unit_changed"]);
    expect(await stock(id)).toBe("-4000.000");
  });

  test("kg to pcs with an answer: an edit from before the change still saves", async () => {
    const { id, bill } = await resized();
    const plan = await call("POST", `${itemPath(id)}/unit-change/preview`, {
      standard_unit: "pcs",
    });
    const changed = await call("POST", `${itemPath(id)}/unit-change`, {
      standard_unit: "pcs",
      sizes: plan.body.groups.map((g: Json) => ({ key: g.key, qty: "2", unit: "pcs" })),
    });
    expect(changed.status).toBe(200);
    const after = await edit(bill, [
      { ...(asShown(bill)[0] as Line), rate: "70", stockUnit: "kg" },
    ]);
    expect(sized(after)).toEqual([["2", "customer", "40.000"]]);
    expect(await stock(id)).toBe("-40.000");
  });
});
