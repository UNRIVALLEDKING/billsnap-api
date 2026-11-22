// Flexible units on linked lines (docs/CUSTOMER_SPECS_PLAN.md B9): the person decides the item's unit and
// what 1 line unit is in it. Real Postgres (compose stack), through the routes; every test has its own
// items and parties.
import { beforeAll, describe, expect, test } from "bun:test";
import { and, asc, eq } from "drizzle-orm";
import { testDatabase, testStorage } from "../../../test/setup";
import { createApp } from "../../app";
import type { AiExtractResult, AiProvider } from "../../platform/ai";
import type { Database } from "../../platform/db/client";
import { createLogger } from "../../platform/logger";
import { Metrics } from "../../platform/metrics";
import type { Queue } from "../../platform/queue";
import type { Storage } from "../../platform/storage/r2";
import { newId } from "../../shared/ids";
import { sum } from "../../shared/money";
import { signToken } from "../auth/tokens";
import { businesses, memberships, users } from "../businesses/businesses.schema";
import { products, vendors } from "../catalog/catalog.schema";
import { savePackSpec } from "../catalog/pack-specs";
import { createExtractHandler } from "../extraction/extract.job";
import {
  inventoryTransactions,
  itemUnits,
  masterProducts,
  stockLots,
} from "../inventory/inventory.schema";
import { createMasterProduct, recordStockIncrement } from "../inventory/inventory.service";
import { replayItems } from "../inventory/replay";
import { billFiles, billLineItems, bills } from "./bills.schema";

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
  await database.db.insert(users).values({ id: userId, name, email: `b9-${userId}@test.local` });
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
  me = await tenant("Flexible Units Traders");
  other = await tenant("Another Traders");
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

const itemPath = (id: string) => `/v1/inventory/master-products/${id}`;
const item = async (unit: string, who: Who = me) =>
  (
    await createMasterProduct(database.db, {
      businessId: who.businessId,
      displayName: `Corn ${newId()}`,
      standardUnit: unit,
    })
  ).id;
const getItem = async (id: string) => (await call("GET", itemPath(id))).body.master_product;
const stock = async (id: string) => (await getItem(id)).current_stock_weight;
const setUnit = async (id: string, unit: string, perUnit: string) => {
  const res = await call("PUT", `${itemPath(id)}/units/${encodeURIComponent(unit)}`, {
    per_unit: perUnit,
  });
  expect(res.status).toBe(200);
};
const adjust = async (id: string, delta: string, unit: string, kind = "correction") => {
  const res = await call("POST", `${itemPath(id)}/adjust`, { delta_weight: delta, unit, kind });
  expect(res.status).toBe(200);
};
const preview = (id: string, to: string, who: Who = me) =>
  call("POST", `${itemPath(id)}/unit-change/preview`, { standard_unit: to }, who);
const change = (id: string, to: string, answers: Json = {}, who: Who = me) =>
  call("POST", `${itemPath(id)}/unit-change`, { standard_unit: to, sizes: [], ...answers }, who);

type Party = { name: string; id?: string };
const party = (name: string): Party => ({ name: `${name} ${newId()}` });

type Line = {
  item: string;
  qty: string;
  unit: string;
  desc?: string;
  rate?: string;
  productId?: string;
  factor?: string;
  save?: boolean;
  qtyUnit?: string;
  stockUnit?: string;
  packs?: string;
  credit?: boolean;
  inStock?: boolean;
};

const body = (
  type: "purchase" | "sale",
  who: Party,
  lines: Line[],
  date = "2026-11-10",
  fee?: string,
) => ({
  type,
  vendor_id: who.id ?? null,
  vendor_name: who.name,
  invoice_number: `B9-${newId().slice(-8)}`,
  bill_date: date,
  lines: lines.map((l) => ({
    description: l.desc ?? "Sweet Corn",
    product_id: l.productId ?? null,
    master_product_id: l.item,
    quantity: l.qty,
    unit: l.unit,
    rate: l.rate ?? "14",
    discount: "0",
    printed_amount: null,
    hsn_sac: null,
    gst_rate: null,
    cgst: "0",
    sgst: "0",
    igst: "0",
    cess: "0",
    flags: [],
    ...(l.factor ? { stock_factor: l.factor } : {}),
    ...(l.save !== undefined ? { save_spec: l.save } : {}),
    ...(l.qtyUnit ? { pack_qty_unit: l.qtyUnit } : {}),
    ...(l.stockUnit ? { stock_unit: l.stockUnit } : {}),
    ...(l.packs ? { pack_count: l.packs, pack_unit: "crate" } : {}),
    ...(l.credit ? { line_kind: "credit", credit_in_stock: l.inStock ?? true } : {}),
  })),
  charges: fee ? [{ label: "Transport", amount: fee }] : [],
});

async function newBill(
  type: "purchase" | "sale",
  status: "needs_review" | "queued" = "needs_review",
) {
  const id = newId();
  await database.db.insert(bills).values({
    id,
    businessId: me.businessId,
    clientRef: newId(),
    type,
    status,
    source: "camera",
    uploadedBy: me.userId,
    droppedAt: new Date(),
  });
  return id;
}

async function confirm(
  type: "purchase" | "sale",
  who: Party,
  lines: Line[],
  date?: string,
  fee?: string,
) {
  const id = await newBill(type);
  return {
    id,
    ...(await call("POST", `/v1/bills/${id}/confirm`, body(type, who, lines, date, fee))),
  };
}

/** Confirms and expects it to work; the party keeps its id for the next bill. */
async function book(
  type: "purchase" | "sale",
  who: Party,
  lines: Line[],
  date?: string,
  fee?: string,
) {
  const res = await confirm(type, who, lines, date, fee);
  expect(res.body.code).toBeUndefined();
  expect(res.status).toBe(200);
  who.id = res.body.vendor_id;
  return res.body;
}

/** A bill as it looks on review, after reading. */
async function review(lines: Line[], type: "purchase" | "sale" = "sale") {
  const billId = await newBill(type);
  await database.db.insert(billLineItems).values(
    lines.map((l, position) => ({
      id: newId(),
      businessId: me.businessId,
      billId,
      position,
      descriptionRaw: l.desc ?? "Sweet Corn",
      suggestedProductId: l.productId ?? null,
      masterProductId: l.item,
      quantity: l.qty,
      unit: l.unit,
      rate: "14",
      amount: "0",
      lineKind: l.credit ? "credit" : "goods",
      creditInStock: l.inStock ?? true,
    })),
  );
  return billId;
}
const getBill = async (id: string) => (await call("GET", `/v1/bills/${id}`)).body;
const lineOf = async (id: string) => (await getBill(id)).lines[0];
const specOf = async (productId: string) => {
  const p = ((await call("GET", "/v1/products")).body as Json[]).find((x) => x.id === productId);
  return [p.pack_unit, p.pack_qty, p.pack_qty_unit];
};
const vendorsNamed = (name: string) =>
  database.db
    .select({ id: vendors.id })
    .from(vendors)
    .where(and(eq(vendors.businessId, me.businessId), eq(vendors.displayName, name)));

/** Reads a stub bill through the real extract handler and returns its view. */
async function extract(who: Party, description: string, unit: string) {
  const billId = await newBill("sale", "queued");
  await database.db.insert(billFiles).values({
    id: newId(),
    businessId: me.businessId,
    billId,
    position: 0,
    storageKey: `test/${billId}`,
    mimeType: "image/jpeg",
    bytes: 7,
    sha256: newId(),
  });
  const output = {
    is_bill: true,
    invoice_number: `X-${newId().slice(-8)}`,
    buyer: { name: who.name, gstin: null },
    counterparty: { name: who.name, gstin: null },
    date_iso: "2026-11-12",
    line_items: [{ description, quantity: "5", unit, rate: "14", amount: "70" }],
    grand_total: "70",
  };
  const ai: AiProvider = {
    name: "stub",
    async extractBill(): Promise<AiExtractResult> {
      return { output, usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1 };
    },
  };
  const storage = {
    async getObject() {
      return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])).body;
    },
  } as unknown as Storage;
  const handler = createExtractHandler({
    database,
    storage,
    ai,
    model: "stub-model",
    log: createLogger({ level: "silent" }),
    retryDelayMs: 0,
  });
  await handler({ id: "job", data: { billId, businessId: me.businessId } });
  return getBill(billId);
}

/** Every row a unit change could touch, as stored. */
async function rowsOf(id: string) {
  const db = database.db;
  const [master] = await db.select().from(masterProducts).where(eq(masterProducts.id, id));
  return {
    master: master && { ...master, updatedAt: null },
    units: await db
      .select()
      .from(itemUnits)
      .where(eq(itemUnits.masterProductId, id))
      .orderBy(asc(itemUnits.unit)),
    ledger: await db
      .select()
      .from(inventoryTransactions)
      .where(eq(inventoryTransactions.masterProductId, id))
      .orderBy(asc(inventoryTransactions.id)),
    lots: await db
      .select()
      .from(stockLots)
      .where(eq(stockLots.masterProductId, id))
      .orderBy(asc(stockLots.id)),
    lines: await db
      .select()
      .from(billLineItems)
      .where(eq(billLineItems.masterProductId, id))
      .orderBy(asc(billLineItems.id)),
    products: await db
      .select()
      .from(products)
      .where(eq(products.masterProductId, id))
      .orderBy(asc(products.id)),
  };
}

const replay = (id: string) =>
  database.tx(({ db }) => replayItems(db, me.businessId, [id]).then(() => undefined));

/** Another replay writes identical rows. */
async function expectStable(id: string) {
  const once = await rowsOf(id);
  await replay(id);
  expect(await rowsOf(id)).toEqual(once);
  await replay(id);
  expect(await rowsOf(id)).toEqual(once);
}

const costed = (id: string, qty: string, unit: string, goods: string, fees: string) =>
  database.tx(({ db }) =>
    recordStockIncrement(db, {
      businessId: me.businessId,
      masterProductId: id,
      deltaQuantity: qty,
      quantityUnit: unit,
      type: "manual_adjustment",
      note: "Opening stock",
      cost: { goods, fees },
      receivedOn: "2026-10-01",
    }),
  );

/** What was paid for the stock that came in with a cost: purchases and costed opening stock. */
const paidIn = async (id: string) =>
  sum(
    (await rowsOf(id)).ledger.flatMap((t) => (t.lotId && t.valueDelta ? [t.valueDelta] : [])),
  ).toFixed(4);

// ---- what 1 line unit is -----------------------------------------------------------------------------

describe("B9: the person defines 1 line unit in the item's unit", () => {
  const cases = [
    // stock, line, factor, qty unit, spec qty, 20 sold takes out, the next 5 sold
    ["kg", "box", "2", "kg", "2", "40.000", "10.000"],
    ["pcs", "box", "12", "pcs", "12", "240.000", "60.000"],
    ["kg", "pcs", "0.2", "g", "200", "4.000", "1.000"],
    ["pcs", "kg", "4", "pcs", "4", "80.000", "20.000"],
    ["kg", "punnet", "0.125", "g", "125", "2.500", "0.625"],
    ["punnet", "styrofoam tray", "6", "punnet", "6", "120.000", "30.000"],
  ] as const;

  for (const [stocked, unit, factor, qtyUnit, qty, out, nextOut] of cases) {
    test(`stock in ${stocked}, sold in ${unit}: 20 takes out ${out} ${stocked}`, async () => {
      const id = await item(stocked);
      const who = party("Flipkart");
      const line = { item: id, qty: "20", unit };
      const asked = await confirm("sale", who, [line]);
      expect(asked.status).toBe(422);
      expect(asked.body.lines[0]).toMatchObject({ reason: "no_factor", name_size: null });

      const sold = await book("sale", who, [
        { ...line, factor, save: true, qtyUnit, stockUnit: stocked },
      ]);
      expect(sold.lines[0]).toMatchObject({
        stock_factor: factor,
        stock_factor_source: "customer",
        stock_qty: out,
        size_check: false,
      });
      expect(await stock(id)).toBe(`-${out}`);
      expect(await specOf(sold.lines[0].product_id)).toEqual([unit, qty, qtyUnit]);

      // The next invoice is read, maps by itself and confirms as shown.
      const next = await extract(who, "Sweet Corn", unit);
      const read = next.lines[0];
      expect(read).toMatchObject({
        master_product_id: id,
        unit,
        stock_factor: factor,
        stock_factor_source: "customer",
        stock_qty: nextOut,
        suggested_spec_source: "party",
        size_check: false,
      });
      const ok = await call(
        "POST",
        `/v1/bills/${next.id}/confirm`,
        body("sale", who, [{ item: id, qty: "5", unit, productId: read.product_id }]),
      );
      expect(ok.status).toBe(200);
      expect(ok.body.lines[0].stock_qty).toBe(nextOut);
      await expectStable(id);

      // The spec route takes the same spec.
      const put = await call("PUT", `/v1/products/${read.product_id}/spec`, {
        pack_unit: unit,
        pack_qty: qty,
        pack_qty_unit: qtyUnit,
      });
      expect(put.status).toBe(200);
    });
  }

  test("a typed unit named like an object key is only a unit", async () => {
    const id = await item("kg");
    const line = { item: id, qty: "2", unit: "constructor" };
    const asked = await confirm("sale", party("Odd"), [line]);
    expect(asked.status).toBe(422);
    expect(asked.body.lines[0].reason).toBe("no_factor");
    await book("sale", party("Odd"), [{ ...line, factor: "3", save: true }]);
    expect(await stock(id)).toBe("-6.000");
  });
});

// ---- the size check ----------------------------------------------------------------------------------

const PEELED = "Sweet Corn Peeled - 200 g";

describe("B9: a size in the name asks", () => {
  test("the bug: 150 pcs of a 200 g name asks; counted in kg it takes out exactly 30 kg", async () => {
    const id = await item("pcs");
    await book(
      "purchase",
      party("Farm"),
      [{ item: id, qty: "400", unit: "pcs", rate: "10", desc: "Corn" }],
      "2026-11-01",
    );
    const billId = await review([{ item: id, qty: "150", unit: "pcs", desc: PEELED }]);
    expect(await lineOf(billId)).toMatchObject({
      stock_factor: null,
      stock_factor_source: null,
      stock_qty: null,
      suggested_spec: { pack_unit: "pcs", pack_qty: "200", pack_qty_unit: "g" },
      suggested_spec_source: "name",
      size_check: true,
    });

    const who = party("Kiranakart");
    const line = { item: id, qty: "150", unit: "pcs", desc: PEELED };
    const before = await rowsOf(id);
    const asked = await call("POST", `/v1/bills/${billId}/confirm`, body("sale", who, [line]));
    expect(asked.status).toBe(422);
    expect(asked.body.code).toBe("unit_conversion_needed");
    expect(asked.body.detail).toContain(who.name);
    expect(asked.body.lines).toEqual([
      {
        index: 0,
        bill_id: billId,
        item_id: id,
        item_name: (await getItem(id)).display_name,
        from_unit: "pcs",
        to_unit: "pcs",
        party_id: null,
        party_name: who.name,
        product_id: null,
        reason: "size_in_name",
        name_size: { qty: "200", unit: "g" },
      },
    ]);
    expect(await rowsOf(id)).toEqual(before);
    expect((await getBill(billId)).status).toBe("needs_review");
    expect(await vendorsNamed(who.name)).toEqual([]);

    // The person counts the item in kg: the farm's pieces are 300 g, this customer's 200 g.
    const plan = (await preview(id, "kg")).body;
    expect(plan.groups).toHaveLength(1);
    const changed = await change(id, "kg", {
      sizes: [{ key: plan.groups[0].key, qty: "300", unit: "g" }],
    });
    expect(changed.status).toBe(200);
    expect(await lineOf(billId)).toMatchObject({ size_check: true, stock_factor: null });
    const ok = await call(
      "POST",
      `/v1/bills/${billId}/confirm`,
      body("sale", who, [{ ...line, factor: "0.2", save: true, qtyUnit: "g", stockUnit: "kg" }]),
    );
    expect(ok.status).toBe(200);
    // 4000 for 120 kg is 33.3333 a kg.
    expect(ok.body.lines[0]).toMatchObject({
      stock_qty: "30.000",
      cost_of_goods: "1000.00",
      gross_profit: "1100.00",
      size_check: false,
    });
    expect(await stock(id)).toBe("90.000");
    await expectStable(id);

    who.id = ok.body.vendor_id;
    const next = await book("sale", who, [{ ...line, qty: "10" }]);
    expect(next.lines[0]).toMatchObject({ stock_qty: "2.000", stock_factor_source: "customer" });
  });

  test("choosing pieces saves 1 pcs = 1 pcs and is never asked again", async () => {
    const id = await item("pcs");
    const who = party("Zepto");
    const line = { item: id, qty: "150", unit: "pcs", desc: PEELED };
    const first = await book("sale", who, [
      { ...line, factor: "1", save: true, qtyUnit: "pcs", stockUnit: "pcs" },
    ]);
    const productId = first.lines[0].product_id;
    expect(await specOf(productId)).toEqual(["pcs", "1", "pcs"]);
    expect(await lineOf(await review([{ ...line, productId }]))).toMatchObject({
      size_check: false,
      stock_factor: "1",
      stock_factor_source: "customer",
      suggested_spec_source: "party",
    });
    const next = await book("sale", who, [line]);
    expect(next.lines[0]).toMatchObject({ stock_qty: "150.000", stock_factor_source: "customer" });
  });

  test("1 pcs = 6 pcs works on both save paths and comes before the same unit", async () => {
    const id = await item("pcs");
    const who = party("Blinkit");
    const line = { item: id, qty: "10", unit: "pcs", desc: "Apple 6 pcs pack" };
    expect((await confirm("sale", who, [line])).body.lines[0].reason).toBe("size_in_name");
    const first = await book("sale", who, [{ ...line, factor: "6", save: true }]);
    const productId = first.lines[0].product_id;
    expect(await specOf(productId)).toEqual(["pcs", "6", "pcs"]);
    expect((await book("sale", who, [line])).lines[0].stock_qty).toBe("60.000");
    const put = await call("PUT", `/v1/products/${productId}/spec`, {
      pack_unit: "pcs",
      pack_qty: "4",
      pack_qty_unit: "pcs",
    });
    expect(put.status).toBe(200);
    expect((await book("sale", who, [line])).lines[0].stock_qty).toBe("40.000");
    expect((await lineOf(first.id)).stock_qty).toBe("60.000");
  });

  test("pcs item with 1 kg = 4 pcs and a 200 g spec: 0.8 pcs per line pcs", async () => {
    const id = await item("pcs");
    await setUnit(id, "kg", "4");
    const who = party("Kiranakart");
    const line = { item: id, qty: "10", unit: "pcs", desc: PEELED };
    expect((await confirm("sale", who, [line])).body.lines[0].reason).toBe("size_in_name");
    const first = await book("sale", who, [{ ...line, factor: "0.8", save: true, qtyUnit: "g" }]);
    expect(await specOf(first.lines[0].product_id)).toEqual(["pcs", "200", "g"]);
    const next = await book("sale", who, [line]);
    expect(next.lines[0]).toMatchObject({ stock_factor: "0.8", stock_qty: "8.000" });
  });

  test("a kg item's general 250 g conflicts with a 200 g name; the party spec then wins", async () => {
    const id = await item("kg");
    await setUnit(id, "pcs", "0.25");
    // The general size is enough when the name agrees.
    const agrees = await book("sale", party("Agrees"), [
      { item: id, qty: "4", unit: "pcs", desc: "Corn - 250 g" },
    ]);
    expect(agrees.lines[0].stock_factor_source).toBe("item");
    const who = party("Differs");
    const line = { item: id, qty: "10", unit: "pcs", desc: PEELED };
    expect((await lineOf(await review([line]))).size_check).toBe(true);
    expect((await confirm("sale", who, [line])).body.lines[0].reason).toBe("size_in_name");
    await book("sale", who, [{ ...line, factor: "0.2", save: true, qtyUnit: "g" }]);
    expect((await book("sale", who, [line])).lines[0]).toMatchObject({
      stock_factor: "0.2",
      stock_factor_source: "customer",
    });
  });

  test("no size, 1 pc, measure lines, containers and lines that move nothing are not flagged", async () => {
    const id = await item("pcs");
    const weighed: Line = { item: id, qty: "3", unit: "kg", desc: PEELED };
    const quiet: Line[] = [
      { item: id, qty: "3", unit: "pcs", desc: "Tomato" },
      { item: id, qty: "3", unit: "pcs", desc: "Cabbage Red - 1 pc" },
      { item: id, qty: "3", unit: "pcs", desc: "4 BOX E cucumber" },
      { item: id, qty: "0", unit: "pcs", desc: PEELED },
      { item: id, qty: "3", unit: "pcs", desc: PEELED, credit: true, inStock: false },
    ];
    const view = await getBill(await review([...quiet, weighed], "purchase"));
    expect(view.lines.map((l: Json) => l.size_check)).toEqual(Array(6).fill(false));
    await book("purchase", party("Quiet"), quiet);
    expect(await stock(id)).toBe("9.000");
    const kg = await confirm("sale", party("Weighed"), [weighed]);
    expect(kg.body.lines[0]).toMatchObject({ reason: "no_factor", name_size: null });
  });

  test("only-this-bill answers the check and saves nothing", async () => {
    const id = await item("pcs");
    const who = party("Once");
    const line = { item: id, qty: "5", unit: "pcs", desc: PEELED };
    const once = await book("sale", who, [{ ...line, factor: "1" }]);
    expect(once.lines[0]).toMatchObject({ stock_factor_source: "manual", size_check: false });
    expect((await confirm("sale", who, [line])).body.lines[0].reason).toBe("size_in_name");
    // An untouched edit keeps the answer; a changed line is asked the same.
    const kept = await call("PUT", `/v1/bills/${once.id}`, body("sale", who, [line]));
    expect([kept.status, kept.body.lines[0].stock_factor_source]).toEqual([200, "manual"]);
    const renamed = { ...line, desc: "Baby Corn - 100 g" };
    const edit = await call("PUT", `/v1/bills/${once.id}`, body("sale", who, [renamed]));
    expect([edit.status, edit.body.lines[0].reason]).toEqual([422, "size_in_name"]);
  });

  test("a party size that can't convert is not replaced by 1 to 1", async () => {
    const id = await item("pcs");
    const who = party("Unfinished");
    const line = { item: id, qty: "5", unit: "pcs", desc: "Corn" };
    const productId = (await book("sale", who, [line])).lines[0].product_id;
    const spec = { pack_unit: "pcs", pack_qty: "200", pack_qty_unit: "g" };
    expect((await call("PUT", `/v1/products/${productId}/spec`, spec)).status).toBe(200);
    expect((await confirm("sale", who, [line])).body.lines[0].reason).toBe("no_factor");
    const named = await confirm("sale", who, [{ ...line, desc: PEELED, productId }]);
    expect(named.body.lines[0].reason).toBe("size_in_name");
    expect(await stock(id)).toBe("-5.000");
  });

  test("a built-in measure takes no spec and no other factor", async () => {
    const id = await item("kg");
    const who = party("Grams");
    const line = { item: id, qty: "500", unit: "g" };
    for (const wrong of [
      { factor: "5", save: true },
      { factor: "0.001", save: true },
      { factor: "5" },
    ]) {
      const res = await confirm("sale", who, [{ ...line, ...wrong }]);
      expect([res.status, res.body.code]).toEqual([422, "validation_failed"]);
    }
    const ok = await book("sale", who, [{ ...line, factor: "0.001" }]);
    expect(ok.lines[0].stock_factor_source).toBe("builtin");
    for (const pack_qty_unit of ["kg", "pcs"]) {
      const put = await call("PUT", `/v1/products/${ok.lines[0].product_id}/spec`, {
        pack_unit: "g",
        pack_qty: "5",
        pack_qty_unit,
      });
      expect([put.status, put.body.code]).toEqual([422, "validation_failed"]);
    }
  });

  test("a pack count never teaches the item one party's size", async () => {
    const id = await item("pcs");
    await book("purchase", party("Bundles"), [
      { item: id, qty: "10", unit: "pcs", factor: "6", save: true, packs: "2" },
    ]);
    expect((await getItem(id)).units).toEqual([]);
  });
});

describe("B9: stock_unit guard", () => {
  test("a factor worked out in an old unit is 409 and writes nothing", async () => {
    const id = await item("pcs");
    const who = party("Late");
    const line = { item: id, qty: "2", unit: "box", factor: "12", save: true, stockUnit: "pcs" };
    expect((await change(id, "kg")).status).toBe(200);
    const before = await rowsOf(id);
    const res = await confirm("sale", who, [line]);
    expect([res.status, res.body.code]).toEqual([409, "stock_unit_changed"]);
    expect((await getBill(res.id)).status).toBe("needs_review");
    expect(await rowsOf(id)).toEqual(before);
    expect(await vendorsNamed(who.name)).toEqual([]);

    // An edit too, also when the item comes through the party's product.
    const booked = await book("sale", who, [{ ...line, stockUnit: "kg" }]);
    const after = await rowsOf(id);
    const payload = body("sale", who, [
      { ...line, productId: booked.lines[0].product_id, factor: "9" },
    ]);
    for (const l of payload.lines as Json[]) l.master_product_id = null;
    const edit = await call("PUT", `/v1/bills/${booked.id}`, payload);
    expect([edit.status, edit.body.code]).toEqual([409, "stock_unit_changed"]);
    expect(await rowsOf(id)).toEqual(after);
  });
});

describe("B9: confirmed bills do not move on deploy", () => {
  test("same, pre-factor, built-in and item lines keep their stock after a spec is saved", async () => {
    const id = await item("pcs");
    await setUnit(id, "kg", "4");
    const who = party("Old bills");
    const line = { item: id, unit: "pcs", desc: PEELED, factor: "1" };
    const same = await book("sale", who, [{ ...line, qty: "150" }]);
    const legacy = await book("sale", who, [{ ...line, qty: "50" }]);
    // As they were stored before this rule, and before factors were stored at all.
    await database.db
      .update(billLineItems)
      .set({ stockFactorSource: "same" })
      .where(eq(billLineItems.billId, same.id));
    await database.db
      .update(billLineItems)
      .set({ stockFactor: null, stockFactorSource: null })
      .where(eq(billLineItems.billId, legacy.id));
    const dozen = await book("sale", who, [{ item: id, qty: "2", unit: "dozen", desc: "Dozens" }]);
    const weighed = await book("sale", who, [{ item: id, qty: "5", unit: "kg", desc: "Weighed" }]);
    expect(await stock(id)).toBe("-244.000");

    for (const [bill, pack_unit, pack_qty, pack_qty_unit] of [
      [same, "pcs", "200", "g"],
      [dozen, "dozen", "10", "pcs"],
      [weighed, "kg", "9", "pcs"],
    ]) {
      const put = await call("PUT", `/v1/products/${bill.lines[0].product_id}/spec`, {
        pack_unit,
        pack_qty,
        pack_qty_unit,
      });
      expect(put.status).toBe(200);
    }
    await replay(id);
    expect(await stock(id)).toBe("-244.000");
    for (const [billId, qty, source] of [
      [same.id, "150.000", "same"],
      [legacy.id, "50.000", "same"],
      [dozen.id, "24.000", "builtin"],
      [weighed.id, "20.000", "item"],
    ]) {
      expect(await lineOf(billId)).toMatchObject({
        stock_qty: qty,
        stock_factor_source: source,
        size_check: false,
      });
    }
    // Only a new line follows the spec.
    const next = await book("sale", who, [{ item: id, qty: "10", unit: "pcs", desc: PEELED }]);
    expect(next.lines[0].stock_qty).toBe("8.000");
  });
});

// ---- changing the item's unit ------------------------------------------------------------------------

/** Every confirmed movement and saved size a change from pcs to kg has to carry. */
async function pieceHistory() {
  const id = await item("pcs");
  await setUnit(id, "kg", "4");
  await setUnit(id, "tray", "30");
  expect((await call("PATCH", itemPath(id), { reorder_level: "100" })).status).toBe(200);
  await costed(id, "100", "pcs", "800", "50");
  const farm = party("Farm");
  const bought = await book(
    "purchase",
    farm,
    [{ item: id, qty: "500", unit: "pcs", rate: "10", desc: "Corn" }],
    "2026-11-01",
    "100",
  );
  const returned = await book(
    "purchase",
    farm,
    [{ item: id, qty: "10", unit: "pcs", rate: "10", desc: "Corn", credit: true }],
    "2026-11-02",
  );
  const pieces = { item: id, unit: "pcs", desc: PEELED, factor: "1", save: true };
  const k = party("Kiranakart");
  const k1 = await book("sale", k, [{ ...pieces, qty: "150" }], "2026-11-03");
  const k2 = await book("sale", k, [{ ...pieces, qty: "300" }], "2026-11-04");
  const z1 = await book(
    "sale",
    party("Zepto"),
    [{ ...pieces, qty: "100", desc: "Sweet Corn - 250 g", save: false }],
    "2026-11-05",
  );
  // A wrong size saved earlier: 1 box = 200 pcs.
  const b1 = await book(
    "sale",
    party("Blinkit"),
    [{ item: id, qty: "1", unit: "box", desc: "Corn box", factor: "200", save: true }],
    "2026-11-06",
  );
  const w1 = await book(
    "sale",
    party("Weighed"),
    [{ item: id, qty: "4", unit: "kg", desc: "Loose corn", factor: "4", save: true }],
    "2026-11-07",
  );
  await adjust(id, "-20", "pcs", "wastage");

  // Saved sizes with no bills: one can't be a weight, one already is.
  const savedSpec = async (name: string, packQty: string, packQtyUnit: string) => {
    const productId = newId();
    await database.db.insert(products).values({
      id: productId,
      businessId: me.businessId,
      vendorId: farm.id as string,
      displayName: name,
      nameNorm: name.toLowerCase(),
      masterProductId: id,
    });
    await savePackSpec(database.db, me.businessId, productId, {
      packUnit: "crate",
      packQty,
      packQtyUnit,
    });
    return productId;
  };
  const crate = await savedSpec("Corn crate", "50", "pcs");
  const weighedCrate = await savedSpec("Corn weighed crate", "9", "kg");
  return { id, farm, k, bought, returned, k1, k2, z1, b1, w1, crate, weighedCrate };
}

describe("B9: pcs to kg with history", () => {
  test("each party keeps its size; stock, cost and profit follow; money is kept", async () => {
    const h = await pieceHistory();
    const { id } = h;
    const billId = await review([{ item: id, qty: "7", unit: "pcs", desc: "Corn" }]);
    await database.db
      .update(billLineItems)
      .set({ stockFactor: "1", stockFactorSource: "same" })
      .where(eq(billLineItems.billId, billId));
    const before = await rowsOf(id);
    const paid = await paidIn(id);

    const seen = await preview(id, "kg");
    expect(seen.status).toBe(200);
    expect(await rowsOf(id)).toEqual(before);
    const plan = seen.body;
    expect(Object.keys(plan).sort()).toEqual([
      "from",
      "groups",
      "manual",
      "reorder_level_cleared",
      "to",
      "units_cleared",
    ]);
    expect(plan).toMatchObject({
      from: "pcs",
      to: "kg",
      manual: { entries: 2, unit: "pcs" },
      units_cleared: ["kg", "tray"],
      reorder_level_cleared: true,
    });
    expect(plan.groups).toHaveLength(5);
    const group = (name: string) => plan.groups.find((g: Json) => g.name === name);
    expect(group(PEELED)).toEqual({
      key: expect.any(String),
      party_name: h.k.name,
      name: PEELED,
      unit: "pcs",
      line_count: 2,
      qty: "450.000",
      suggested: { qty: "200", unit: "g" },
    });
    expect(group("Corn")).toMatchObject({
      party_name: h.farm.name,
      line_count: 2,
      qty: "510.000",
      suggested: null,
    });
    expect(group("Sweet Corn - 250 g").suggested).toEqual({ qty: "250", unit: "g" });
    expect(group("Corn crate")).toMatchObject({
      party_name: h.farm.name,
      unit: "crate",
      line_count: 0,
      qty: "0.000",
    });

    const answer = (name: string, qty: string, unit: string) => ({
      key: group(name).key,
      qty,
      unit,
    });
    const changed = await change(id, "kg", {
      sizes: [
        answer("Corn", "300", "g"),
        answer(PEELED, "200", "g"),
        answer("Sweet Corn - 250 g", "250", "g"),
        answer("Corn box", "5", "kg"),
        answer("Corn crate", "10", "kg"),
      ],
      manual_size: { qty: "250", unit: "g" },
    });
    expect(changed.status).toBe(200);
    expect(Object.keys(changed.body)).toEqual(["master_product"]);
    // 25 + 150 - 3 - 30 - 60 - 25 - 5 - 4 - 5
    expect(changed.body.master_product).toMatchObject({
      standard_unit: "kg",
      current_stock_weight: "43.000",
      avg_cost: "34.0000",
      stock_value: "1462.00",
      reorder_level: null,
      units: [],
    });
    expect(await paidIn(id)).toBe(paid);
    expect((await rowsOf(id)).lots.map((l) => [l.qty, l.landedUnitCost]).sort()).toEqual([
      ["150.000", "34.0000"],
      ["25.000", "34.0000"],
    ]);
    expect(await lineOf(h.returned.id)).toMatchObject({
      stock_qty: "3.000",
      credit_result: "-2.00",
    });
    expect(await lineOf(h.k1.id)).toMatchObject({
      stock_qty: "30.000",
      cost_of_goods: "1020.00",
      gross_profit: "1080.00",
      stock_factor_source: "customer",
    });
    expect((await lineOf(h.k2.id)).stock_qty).toBe("60.000");
    expect((await lineOf(h.z1.id)).stock_qty).toBe("25.000");
    expect((await lineOf(h.b1.id)).stock_qty).toBe("5.000");
    expect(await lineOf(h.w1.id)).toMatchObject({
      stock_qty: "4.000",
      stock_factor_source: "same",
    });

    expect(await specOf(h.k1.lines[0].product_id)).toEqual(["pcs", "200", "g"]);
    expect(await specOf(h.z1.lines[0].product_id)).toEqual(["pcs", "250", "g"]);
    expect(await specOf(h.b1.lines[0].product_id)).toEqual(["box", "5", "kg"]);
    expect(await specOf(h.bought.lines[0].product_id)).toEqual(["pcs", "300", "g"]);
    expect(await specOf(h.crate)).toEqual(["crate", "10", "kg"]);
    expect(await specOf(h.weighedCrate)).toEqual(["crate", "9", "kg"]);

    // A bill on review keeps no factor worked out in pcs.
    const [stale] = await database.db
      .select()
      .from(billLineItems)
      .where(eq(billLineItems.billId, billId));
    expect([stale?.stockFactor, stale?.stockFactorSource]).toEqual([null, null]);
    await expectStable(id);

    // Each party's next bill uses its own size; nobody else gets one.
    const next = await book("sale", h.k, [{ item: id, qty: "10", unit: "pcs", desc: PEELED }]);
    expect(next.lines[0].stock_qty).toBe("2.000");
    const stranger = await confirm("sale", party("New"), [{ item: id, qty: "1", unit: "pcs" }]);
    expect(stranger.body.lines[0].reason).toBe("no_factor");
  });

  test("missing, unknown, duplicate or unusable answers write nothing", async () => {
    const { id } = await pieceHistory();
    const before = await rowsOf(id);
    const plan = (await preview(id, "kg")).body;
    const keys: string[] = plan.groups.map((g: Json) => g.key);
    const none = await change(id, "kg", { manual_size: null });
    expect([none.status, none.body.code]).toEqual([422, "unit_change_incomplete"]);
    expect([none.body.keys, none.body.manual]).toEqual([keys, true]);

    const sizes = keys.map((key) => ({ key, qty: "200", unit: "g" }));
    const manual_size = { qty: "250", unit: "g" };
    const noManual = await change(id, "kg", { sizes });
    expect([noManual.body.keys, noManual.body.manual]).toEqual([[], true]);
    const oneShort = await change(id, "kg", { sizes: sizes.slice(1), manual_size });
    expect([oneShort.body.keys, oneShort.body.manual]).toEqual([[keys[0]], false]);

    const [first, ...rest] = sizes;
    for (const bad of [
      [...sizes, { key: "not-a-group", qty: "1", unit: "kg" }],
      [...sizes, first],
      [{ ...first, unit: "pcs" }, ...rest],
      [{ ...first, qty: "0" }, ...rest],
    ]) {
      const res = await change(id, "kg", { sizes: bad, manual_size });
      expect([res.status, res.body.code]).toEqual([422, "validation_failed"]);
    }
    // So small that the costed opening stock would lose its lot, and with it its cost.
    const tiny = await change(id, "kg", { sizes, manual_size: { qty: "0.001", unit: "g" } });
    expect([tiny.status, tiny.body.code]).toEqual([422, "validation_failed"]);
    expect(await rowsOf(id)).toEqual(before);
  });

  test("a size that rounds a paid purchase down to nothing writes nothing", async () => {
    const id = await item("pcs");
    await book("purchase", party("Tiny"), [{ item: id, qty: "100", unit: "pcs", rate: "10" }]);
    const before = await rowsOf(id);
    const key = (await preview(id, "kg")).body.groups[0].key;
    const tiny = await change(id, "kg", { sizes: [{ key, qty: "0.001", unit: "g" }] });
    expect([tiny.status, tiny.body.code]).toEqual([422, "validation_failed"]);
    expect(await rowsOf(id)).toEqual(before);
  });

  test("another business gets 404 and its keys are refused", async () => {
    const id = await item("pcs");
    await book("sale", party("Mine"), [{ item: id, qty: "3", unit: "pcs" }]);
    const before = await rowsOf(id);
    const key = (await preview(id, "kg")).body.groups[0].key;
    expect((await preview(id, "kg", other)).status).toBe(404);
    const answers = { sizes: [{ key, qty: "1", unit: "kg" }] };
    expect((await change(id, "kg", answers, other)).status).toBe(404);
    const theirs = await item("pcs", other);
    const crossed = await change(theirs, "kg", answers, other);
    expect([crossed.status, crossed.body.code]).toEqual([422, "validation_failed"]);
    expect((await preview("not-an-id", "kg")).status).toBe(404);
    expect((await change(newId(), "kg")).status).toBe(404);
    expect(await rowsOf(id)).toEqual(before);
  });
});

describe("B9: kg to pcs, and everything between", () => {
  test("kg to pcs with history works the same, and the next bills use each answer", async () => {
    const id = await item("kg");
    const farm = party("Farm");
    const bought = await book(
      "purchase",
      farm,
      [{ item: id, qty: "100", unit: "kg", rate: "50", desc: "Corn" }],
      "2026-11-01",
    );
    const f = party("Flipkart");
    const boxes = await book(
      "sale",
      f,
      [{ item: id, qty: "20", unit: "box", rate: "200", factor: "2", save: true }],
      "2026-11-02",
    );
    const z = party("Zepto");
    const pieces = await book(
      "sale",
      z,
      [{ item: id, qty: "20", unit: "pcs", desc: PEELED, factor: "0.2", save: true, qtyUnit: "g" }],
      "2026-11-03",
    );
    const g = party("Loose");
    const grams = await book("sale", g, [{ item: id, qty: "500", unit: "g" }], "2026-11-04");
    await adjust(id, "-1", "kg", "wastage");

    const before = await rowsOf(id);
    const plan = (await preview(id, "pcs")).body;
    expect(await rowsOf(id)).toEqual(before);
    expect(plan).toMatchObject({
      from: "kg",
      to: "pcs",
      manual: { entries: 1, unit: "kg" },
      units_cleared: [],
      reorder_level_cleared: false,
    });
    expect(plan.groups.map((x: Json) => x.unit).sort()).toEqual(["box", "g", "kg", "pcs"]);
    expect(plan.groups.map((x: Json) => x.suggested)).toEqual([null, null, null, null]);
    const size: Record<string, string> = { kg: "4", box: "12", pcs: "1", g: "0.004" };
    const changed = await change(id, "pcs", {
      sizes: plan.groups.map((x: Json) => ({ key: x.key, qty: size[x.unit], unit: "pcs" })),
      manual_size: { qty: "4", unit: "pcs" },
    });
    expect(changed.status).toBe(200);
    // 400 - 240 - 20 - 2 - 4
    expect(changed.body.master_product).toMatchObject({
      standard_unit: "pcs",
      current_stock_weight: "134.000",
      avg_cost: "12.5000",
      stock_value: "1675.00",
      units: [],
    });
    expect(await paidIn(id)).toBe("5000.0000");
    expect(await lineOf(boxes.id)).toMatchObject({
      stock_qty: "240.000",
      cost_of_goods: "3000.00",
      gross_profit: "1000.00",
    });
    expect((await lineOf(pieces.id)).stock_qty).toBe("20.000");
    expect((await lineOf(grams.id)).stock_qty).toBe("2.000");
    expect(await specOf(bought.lines[0].product_id)).toEqual(["kg", "4", "pcs"]);
    expect(await specOf(pieces.lines[0].product_id)).toEqual(["pcs", "1", "pcs"]);
    await expectStable(id);

    for (const [who, line, out] of [
      [farm, { item: id, qty: "10", unit: "kg", desc: "Corn" }, "40.000"],
      [f, { item: id, qty: "1", unit: "box" }, "12.000"],
      [z, { item: id, qty: "5", unit: "pcs", desc: PEELED }, "5.000"],
      [g, { item: id, qty: "250", unit: "g" }, "1.000"],
    ] as const) {
      const type = who === farm ? "purchase" : "sale";
      expect((await book(type, who, [line])).lines[0].stock_qty).toBe(out);
    }

    // And back again: kg and g lines need no answer, the others do.
    const back = (await preview(id, "kg")).body;
    expect(back.groups.map((x: Json) => x.unit).sort()).toEqual(["box", "pcs"]);
    const perUnit: Record<string, string> = { box: "2", pcs: "0.2" };
    const undone = await change(id, "kg", {
      sizes: back.groups.map((x: Json) => ({ key: x.key, qty: perUnit[x.unit], unit: "kg" })),
      manual_size: { qty: "0.25", unit: "kg" },
    });
    expect(undone.status).toBe(200);
    // 100 + 10 - 40 - 2 - 4 - 1 - 0.5 - 0.25 - 1
    expect(undone.body.master_product.current_stock_weight).toBe("61.250");
    await expectStable(id);
  });

  test("a typed unit as the old and as the new stock unit", async () => {
    const id = await item("punnet");
    await book("sale", party("Trays"), [
      { item: id, qty: "4", unit: "tray", factor: "6", save: true },
    ]);
    const toKg = (await preview(id, "kg")).body;
    expect(toKg.groups).toMatchObject([{ unit: "tray", line_count: 1, qty: "4.000" }]);
    const inKg = await change(id, "kg", {
      sizes: [{ key: toKg.groups[0].key, qty: "750", unit: "g" }],
    });
    expect(inKg.body.master_product.current_stock_weight).toBe("-3.000");

    const toTyped = (await preview(id, "styrofoam tray")).body;
    const inTyped = await change(id, "styrofoam tray", {
      sizes: [{ key: toTyped.groups[0].key, qty: "2", unit: "styrofoam tray" }],
    });
    expect(inTyped.body.master_product).toMatchObject({
      standard_unit: "styrofoam tray",
      current_stock_weight: "-8.000",
    });
    await expectStable(id);
  });

  test("no history or specs: switches freely in any direction", async () => {
    const id = await item("kg");
    await setUnit(id, "box", "10");
    let from = "kg";
    for (const [n, to] of ["pcs", "kg", "punnet", "box", "kg"].entries()) {
      expect((await preview(id, to)).body).toEqual({
        from,
        to,
        groups: [],
        manual: null,
        units_cleared: n === 0 ? ["box"] : [],
        reorder_level_cleared: false,
      });
      const res = await change(id, to);
      expect(res.status).toBe(200);
      expect(res.body.master_product.standard_unit).toBe(to);
      from = to;
    }
    // A retry of the same change is harmless.
    expect((await change(id, "kg")).status).toBe(200);
  });

  test("the same kind of unit (kg to g) asks nothing and keeps specs, sizes and money", async () => {
    const id = await item("kg");
    await setUnit(id, "box", "5");
    await costed(id, "3.5", "kg", "140.43", "10.11");
    await book("purchase", party("Credit"), [
      { item: id, qty: "2", unit: "crate", desc: "Less crate", credit: true, inStock: false },
    ]);
    await book("sale", party("Boxes"), [{ item: id, qty: "0.5", unit: "box" }]);
    expect((await preview(id, "g")).body).toEqual({
      from: "kg",
      to: "g",
      groups: [],
      manual: null,
      units_cleared: [],
      reorder_level_cleared: false,
    });
    const res = await change(id, "g");
    expect(res.status).toBe(200);
    expect(res.body.master_product.current_stock_weight).toBe("1000.000");
    expect(res.body.master_product.units[0]).toMatchObject({ unit: "box", per_unit: "5000" });
    expect(await paidIn(id)).toBe("150.5400");
    await expectStable(id);
  });

  test("costed opening stock keeps its exact total through an uneven size", async () => {
    const id = await item("pcs");
    await costed(id, "7", "pcs", "100", "3.33");
    const res = await change(id, "kg", { manual_size: { qty: "333", unit: "g" } });
    expect(res.status).toBe(200);
    expect(res.body.master_product.current_stock_weight).toBe("2.331");
    expect(await paidIn(id)).toBe("103.3300");
    await expectStable(id);
  });

  test("an older bill with another size isn't given the party's newer one", async () => {
    const id = await item("pcs");
    await setUnit(id, "kg", "4");
    const who = party("Resized");
    const line = { item: id, qty: "10", unit: "box", save: true, qtyUnit: "g" };
    const old = await book("sale", who, [{ ...line, factor: "0.8" }], "2026-11-01");
    const now = await book("sale", who, [{ ...line, factor: "1" }], "2026-11-02");
    const plan = (await preview(id, "kg")).body;
    // 250 g is the party's size and is known; the older bill's own size has to be said.
    expect(plan.groups).toMatchObject([{ unit: "box", line_count: 1, qty: "10.000" }]);
    const res = await change(id, "kg", {
      sizes: [{ key: plan.groups[0].key, qty: "200", unit: "g" }],
    });
    expect(res.status).toBe(200);
    expect((await lineOf(old.id)).stock_qty).toBe("2.000");
    expect((await lineOf(now.id)).stock_qty).toBe("2.500");
    expect(await specOf(now.lines[0].product_id)).toEqual(["box", "250", "g"]);
  });
});
