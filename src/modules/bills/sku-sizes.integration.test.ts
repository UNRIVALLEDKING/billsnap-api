// Every SKU of a party maps on its own to the item's base unit (docs/CUSTOMER_SPECS_PLAN.md B10): a SKU is
// party + invoice name + invoice unit, each with its own size. Real Postgres (compose stack), through the
// routes; every test has its own items and parties.
import { beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { testDatabase, testStorage } from "../../../test/setup";
import { createApp } from "../../app";
import type { AiExtractResult, AiProvider } from "../../platform/ai";
import type { Database } from "../../platform/db/client";
import { createLogger } from "../../platform/logger";
import { Metrics } from "../../platform/metrics";
import type { Queue } from "../../platform/queue";
import type { Storage } from "../../platform/storage/r2";
import { newId } from "../../shared/ids";
import { signToken } from "../auth/tokens";
import { businesses, memberships, users } from "../businesses/businesses.schema";
import { productAliases, products } from "../catalog/catalog.schema";
import { createExtractHandler } from "../extraction/extract.job";
import { createMasterProduct } from "../inventory/inventory.service";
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
  await database.db.insert(users).values({ id: userId, name, email: `b10-${userId}@test.local` });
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
  me = await tenant("Sku Sizes Traders");
  other = await tenant("Neighbour Traders");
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

type Party = { name: string; id?: string };
const party = (name: string): Party => ({ name: `${name} ${newId()}` });

/** A size as typed: qty, unit, and the size of 1 piece when the kinds differ. */
type Size = {
  qty?: string;
  unit?: string;
  each?: string | undefined;
  eachUnit?: string | undefined;
  factor?: string;
};
type Line = {
  item: string | null;
  desc: string;
  qty: string;
  unit: string;
  rate?: string;
  productId?: string;
  sameSku?: boolean;
  size?: Size;
  save?: boolean;
};

const body = (type: "purchase" | "sale", who: Party, lines: Line[], date = "2026-11-10") => ({
  type,
  vendor_id: who.id ?? null,
  vendor_name: who.name,
  invoice_number: `B10-${newId().slice(-8)}`,
  bill_date: date,
  lines: lines.map((l) => ({
    description: l.desc,
    product_id: l.productId ?? null,
    master_product_id: l.item,
    quantity: l.qty,
    unit: l.unit,
    rate: l.rate ?? "100",
    discount: "0",
    printed_amount: null,
    hsn_sac: null,
    gst_rate: null,
    cgst: "0",
    sgst: "0",
    igst: "0",
    cess: "0",
    flags: [],
    ...(l.sameSku ? { same_sku: true } : {}),
    ...(l.size
      ? {
          save_spec: l.save ?? true,
          ...(l.size.qty ? { pack_qty: l.size.qty } : {}),
          ...(l.size.unit ? { pack_qty_unit: l.size.unit } : {}),
          ...(l.size.each ? { each_qty: l.size.each } : {}),
          ...(l.size.eachUnit ? { each_qty_unit: l.size.eachUnit } : {}),
          ...(l.size.factor ? { stock_factor: l.size.factor } : {}),
        }
      : {}),
  })),
  charges: [],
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

async function confirm(type: "purchase" | "sale", who: Party, lines: Line[], date?: string) {
  const id = await newBill(type);
  return { id, ...(await call("POST", `/v1/bills/${id}/confirm`, body(type, who, lines, date))) };
}

async function book(type: "purchase" | "sale", who: Party, lines: Line[], date?: string) {
  const res = await confirm(type, who, lines, date);
  expect(res.body.code).toBeUndefined();
  expect(res.status).toBe(200);
  who.id = res.body.vendor_id;
  return res.body;
}

/** Reads a stub bill through the real extract handler and returns its view. */
async function extract(who: Party, lines: Array<{ desc: string; qty: string; unit: string }>) {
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
    line_items: lines.map((l) => ({
      description: l.desc,
      quantity: l.qty,
      unit: l.unit,
      rate: "100",
      amount: String(Number(l.qty) * 100),
    })),
    grand_total: String(lines.reduce((total, l) => total + Number(l.qty) * 100, 0)),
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
  return (await call("GET", `/v1/bills/${billId}`)).body;
}

const productOf = async (id: string, who: Who = me) =>
  ((await call("GET", "/v1/products", undefined, who)).body as Json[]).find((p) => p.id === id);
const sizesOf = async (id: string) => (await productOf(id)).pack_sizes;
const size = (
  pack_unit: string,
  pack_qty: string,
  pack_qty_unit: string,
  each_qty: string | null = null,
  each_qty_unit: string | null = null,
) => ({ pack_unit, pack_qty, pack_qty_unit, each_qty, each_qty_unit });
const lineOf = async (billId: string) => (await call("GET", `/v1/bills/${billId}`)).body.lines[0];
const replay = (id: string) =>
  database.tx(({ db }) => replayItems(db, me.businessId, [id]).then(() => undefined));

const BY_WEIGHT = "Corn unbranded";
const BY_PIECE = "Corn small box";
const flipkartBill = (id: string): Line[] => [
  {
    item: id,
    desc: BY_WEIGHT,
    qty: "4",
    unit: "box",
    size: { qty: "2", unit: "kg", each: "250", eachUnit: "g" },
  },
  {
    item: id,
    desc: BY_PIECE,
    qty: "3",
    unit: "small box",
    size: { qty: "6", unit: "pcs", each: "200", eachUnit: "g" },
  },
];

// ---- the table ---------------------------------------------------------------------------------------

describe("B10: each SKU on one bill converts into the item's base unit", () => {
  const table = [
    {
      base: "kg",
      // Two lots, 30 and 50 a kg: 40 on average.
      lots: ["10", "30", "50"],
      out: ["8.000", "3.600"],
      cost: ["320.00", "144.00"],
      profit: ["80.00", "156.00"],
      left: "8.400",
      open: ["0.000", "8.400"],
      next: ["2.000", "2.400"],
    },
    {
      base: "pcs",
      lots: ["40", "5", "15"],
      out: ["32.000", "18.000"],
      cost: ["320.00", "180.00"],
      profit: ["80.00", "120.00"],
      left: "30.000",
      open: ["0.000", "30.000"],
      next: ["8.000", "12.000"],
    },
  ] as const;

  for (const row of table) {
    test(`corn in ${row.base}: 4 box and 3 small box, then a bill that asks nothing`, async () => {
      const id = await item(row.base);
      const [qty, cheap, dear] = row.lots;
      for (const [rate, date] of [
        [cheap, "2026-11-01"],
        [dear, "2026-11-02"],
      ] as const) {
        await book(
          "purchase",
          party("Farm"),
          [{ item: id, desc: "Corn", qty, unit: row.base, rate }],
          date,
        );
      }

      const who = party("Flipkart");
      const bill = await book("sale", who, flipkartBill(id));
      expect(bill.lines.map((l: Json) => l.stock_qty)).toEqual([...row.out]);
      expect(bill.lines.map((l: Json) => l.cost_of_goods)).toEqual([...row.cost]);
      expect(bill.lines.map((l: Json) => l.gross_profit)).toEqual([...row.profit]);
      expect(bill.lines.map((l: Json) => l.stock_factor_source)).toEqual(["customer", "customer"]);
      // 11.6 kg or 50 pcs in all.
      expect(await stock(id)).toBe(row.left);
      const lots = (await call("GET", `${itemPath(id)}/lots`)).body.items as Json[];
      expect(lots.map((l) => l.remaining_qty).sort()).toEqual([...row.open]);

      const [weighed, counted] = bill.lines.map((l: Json) => l.product_id);
      expect(weighed).not.toBe(counted);
      expect(await sizesOf(weighed)).toEqual([size("box", "2", "kg", "250", "g")]);
      expect(await sizesOf(counted)).toEqual([size("small box", "6", "pcs", "200", "g")]);
      // The piece weight is the SKU's, never the item's.
      expect((await getItem(id)).units).toEqual([]);

      const next = await extract(who, [
        { desc: BY_WEIGHT, qty: "1", unit: "box" },
        { desc: BY_PIECE, qty: "2", unit: "small box" },
      ]);
      expect(next.lines.map((l: Json) => l.product_id)).toEqual([weighed, counted]);
      expect(next.lines.map((l: Json) => l.stock_qty)).toEqual([...row.next]);
      expect(next.lines.map((l: Json) => l.size_check)).toEqual([false, false]);
      expect(next.lines.map((l: Json) => l.suggested_spec)).toEqual([
        size("box", "2", "kg", "250", "g"),
        size("small box", "6", "pcs", "200", "g"),
      ]);
      const ok = await call(
        "POST",
        `/v1/bills/${next.id}/confirm`,
        body("sale", who, [
          { item: id, desc: BY_WEIGHT, qty: "1", unit: "box", productId: weighed },
          { item: id, desc: BY_PIECE, qty: "2", unit: "small box", productId: counted },
        ]),
      );
      expect(ok.status).toBe(200);
      expect(ok.body.lines.map((l: Json) => l.stock_qty)).toEqual([...row.next]);

      const settled = await stock(id);
      await replay(id);
      expect(await stock(id)).toBe(settled);
    });
  }

  test("the equivalent can be typed directly, and the item's units are the last resort", async () => {
    const id = await item("kg");
    const direct = await book("sale", party("Direct"), [
      { item: id, desc: BY_PIECE, qty: "3", unit: "small box", size: { qty: "1.2", unit: "kg" } },
    ]);
    expect(direct.lines[0].stock_qty).toBe("3.600");

    const put = await call("PUT", `${itemPath(id)}/units/pcs`, { per_unit: "0.5" });
    expect(put.status).toBe(200);
    const size6 = { qty: "6", unit: "pcs" };
    const general = await book("sale", party("General"), [
      { item: id, desc: BY_PIECE, qty: "1", unit: "small box", size: size6 },
    ]);
    expect(general.lines[0].stock_qty).toBe("3.000");
    const own = await book("sale", party("Own piece"), [
      {
        item: id,
        desc: BY_PIECE,
        qty: "1",
        unit: "small box",
        size: { ...size6, each: "200", eachUnit: "g" },
      },
    ]);
    expect(own.lines[0].stock_qty).toBe("1.200");
  });

  test("a kg line on a pcs item can say its piece", async () => {
    const id = await item("pcs");
    const who = party("Weighed");
    const line = { item: id, desc: "Loose corn", qty: "3", unit: "kg" };
    const first = await book("sale", who, [
      { ...line, size: { qty: "1", unit: "kg", each: "250", eachUnit: "g" } },
    ]);
    expect(first.lines[0].stock_qty).toBe("12.000");
    expect((await book("sale", who, [line])).lines[0].stock_qty).toBe("12.000");
  });

  test("the same name in two units keeps two sizes", async () => {
    const id = await item("kg");
    const who = party("Two units");
    const bill = await book("sale", who, [
      { item: id, desc: "Corn", qty: "1", unit: "box", size: { qty: "2", unit: "kg" } },
      { item: id, desc: "Corn", qty: "1", unit: "small box", size: { qty: "500", unit: "g" } },
    ]);
    const [a, b] = bill.lines.map((l: Json) => l.product_id);
    expect(a).toBe(b);
    expect(await sizesOf(a)).toEqual([size("box", "2", "kg"), size("small box", "500", "g")]);
    expect(await stock(id)).toBe("-2.500");
    const next = await book("sale", who, [
      { item: id, desc: "Corn", qty: "2", unit: "box" },
      { item: id, desc: "Corn", qty: "2", unit: "small box" },
    ]);
    expect(next.lines.map((l: Json) => l.stock_qty)).toEqual(["4.000", "1.000"]);
  });

  test("two new lines of one new SKU: neither is offered an unsaved product id", async () => {
    const id = await item("kg");
    const res = await confirm("sale", party("Unsaved"), [
      { item: id, desc: "Corn", qty: "1", unit: "box" },
      { item: id, desc: "Corn", qty: "1", unit: "small box" },
    ]);
    expect(res.status).toBe(422);
    expect(res.body.lines.map((l: Json) => l.product_id)).toEqual([null, null]);
  });
});

// ---- which SKU a reviewed line is --------------------------------------------------------------------

describe("B10: the reviewed name decides the SKU", () => {
  async function twoSkus() {
    const id = await item("kg");
    const who = party("Flipkart");
    const bill = await book("sale", who, flipkartBill(id));
    const [weighed, counted] = bill.lines.map((l: Json) => l.product_id) as [string, string];
    return { id, who, weighed, counted };
  }
  const aliasesOf = async (productId: string) =>
    (
      await database.db
        .select({ norm: productAliases.aliasNorm })
        .from(productAliases)
        .where(eq(productAliases.productId, productId))
    )
      .map((a) => a.norm)
      .sort();

  test("renamed to another SKU's name: that SKU and its size, and no alias is taught", async () => {
    const { id, who, weighed, counted } = await twoSkus();
    for (const sameSku of [false, true]) {
      const bill = await book("sale", who, [
        { item: id, desc: BY_PIECE, qty: "1", unit: "small box", productId: weighed, sameSku },
      ]);
      expect(bill.lines[0]).toMatchObject({ product_id: counted, stock_qty: "1.200" });
    }
    expect(await aliasesOf(weighed)).toEqual(["corn unbranded"]);
  });

  test("renamed to a new name: a new SKU with no size of the old one", async () => {
    const { id, who, weighed } = await twoSkus();
    const line = { item: id, desc: "Corn premium", qty: "1", unit: "box", productId: weighed };
    const asked = await confirm("sale", who, [line]);
    expect(asked.status).toBe(422);
    expect(asked.body.lines[0]).toMatchObject({ reason: "no_factor", product_id: null });
    const bill = await book("sale", who, [{ ...line, size: { qty: "3", unit: "kg" } }]);
    const premium = bill.lines[0].product_id;
    expect(premium).not.toBe(weighed);
    expect(await sizesOf(premium)).toEqual([size("box", "3", "kg")]);
    expect(await sizesOf(weighed)).toEqual([size("box", "2", "kg", "250", "g")]);
    expect(await aliasesOf(weighed)).toEqual(["corn unbranded"]);
  });

  test("same_sku keeps the SKU and learns the spelling", async () => {
    const { id, who, weighed } = await twoSkus();
    const desc = "Corn un-brandd";
    const bill = await book("sale", who, [
      { item: id, desc, qty: "1", unit: "box", productId: weighed, sameSku: true },
    ]);
    expect(bill.lines[0]).toMatchObject({ product_id: weighed, stock_qty: "2.000" });
    expect(await aliasesOf(weighed)).toEqual(["corn un brandd", "corn unbranded"]);
    const next = await extract(who, [{ desc, qty: "1", unit: "box" }]);
    expect(next.lines[0]).toMatchObject({ product_id: weighed, stock_qty: "2.000" });
  });

  test("same_sku of another party or business is a new SKU and writes nothing there", async () => {
    const { id, weighed } = await twoSkus();
    const line = {
      item: id,
      desc: "Their corn",
      qty: "1",
      unit: "box",
      productId: weighed,
      sameSku: true,
      size: { qty: "9", unit: "kg" },
    };
    const otherParty = await book("sale", party("Zepto"), [line]);
    expect(otherParty.lines[0].product_id).not.toBe(weighed);

    const theirs = await item("kg", other);
    const billId = newId();
    await database.db.insert(bills).values({
      id: billId,
      businessId: other.businessId,
      clientRef: newId(),
      type: "sale",
      status: "needs_review",
      source: "camera",
      uploadedBy: other.userId,
      droppedAt: new Date(),
    });
    const crossed = await call(
      "POST",
      `/v1/bills/${billId}/confirm`,
      body("sale", party("Flipkart"), [{ ...line, item: theirs }]),
      other,
    );
    expect(crossed.status).toBe(200);
    expect(crossed.body.lines[0].product_id).not.toBe(weighed);
    expect(await aliasesOf(weighed)).toEqual(["corn unbranded"]);
    expect(await sizesOf(weighed)).toEqual([size("box", "2", "kg", "250", "g")]);
  });

  test("another business's item is never mapped to the new SKU", async () => {
    const theirs = await item("kg", other);
    const res = await book("sale", party("Wrong item"), [
      { item: theirs, desc: "Corn", qty: "1", unit: "box", size: { qty: "2", unit: "kg" } },
    ]);
    const product = await productOf(res.lines[0].product_id);
    expect([product.master_product_id, product.pack_sizes]).toEqual([null, []]);
  });

  test("a name with no letters is still one SKU", async () => {
    const id = await item("kg");
    const who = party("Symbols");
    const line = { item: id, desc: "---", qty: "1", unit: "box" };
    const first = await book("sale", who, [{ ...line, size: { qty: "2", unit: "kg" } }]);
    const next = await book("sale", who, [line]);
    expect(next.lines[0].product_id).toBe(first.lines[0].product_id);
  });

  test("a SKU first seen without an item keeps the item it is linked to later", async () => {
    const id = await item("kg");
    const who = party("Linked later");
    const line = { desc: "Corn", qty: "1", unit: "kg" };
    const first = await book("sale", who, [{ ...line, item: null }]);
    await book("sale", who, [{ ...line, item: id }]);
    expect((await productOf(first.lines[0].product_id)).master_product_id).toBe(id);
  });
});

// ---- sizes as typed ----------------------------------------------------------------------------------

describe("B10: a size is saved as typed", () => {
  const small = { qty: "6", unit: "pcs", each: "200", eachUnit: "g" };
  const line = (id: string, over: Size = {}): Line => ({
    item: id,
    desc: BY_PIECE,
    qty: "3",
    unit: "small box",
    size: { ...small, ...over },
  });

  test("a factor that disagrees is 422 size_mismatch; rounding is not", async () => {
    const id = await item("kg");
    const who = party("Mismatch");
    const bad = await confirm("sale", who, [line(id, { factor: "1.25" })]);
    expect([bad.status, bad.body.code, bad.body.lines]).toEqual([422, "size_mismatch", [0]]);
    expect((await call("GET", `/v1/bills/${bad.id}`)).body.status).toBe("needs_review");
    expect(await stock(id)).toBe("0.000");
    const once = await confirm("sale", who, [{ ...line(id, { factor: "1.25" }), save: false }]);
    expect([once.status, once.body.code]).toEqual([422, "size_mismatch"]);

    const pcs = await item("pcs");
    // 2000 / 300 is 6.666666...
    const rounded = await book("sale", party("Rounded"), [
      {
        item: pcs,
        desc: BY_WEIGHT,
        qty: "3",
        unit: "box",
        size: { qty: "2", unit: "kg", each: "300", eachUnit: "g", factor: "6.666666" },
      },
    ]);
    expect(rounded.lines[0]).toMatchObject({ stock_factor: "6.666667", stock_qty: "20.000" });
  });

  test("a size that can't convert, or a broken piece size, is refused", async () => {
    const id = await item("kg");
    for (const over of [
      { each: undefined, eachUnit: undefined },
      { eachUnit: undefined },
      { eachUnit: "pcs" },
    ]) {
      const res = await confirm("sale", party("Broken"), [line(id, over)]);
      expect([res.status, res.body.code]).toEqual([422, "validation_failed"]);
    }
  });

  test("two sizes for one SKU and unit is 422 sku_size_conflict; the same size twice is fine", async () => {
    const id = await item("kg");
    const who = party("Conflict");
    const other5: Line = {
      item: id,
      desc: BY_WEIGHT,
      qty: "1",
      unit: "box",
      size: { qty: "5", unit: "kg" },
    };
    const res = await confirm("sale", who, [line(id), other5, line(id, { qty: "8" })]);
    expect([res.status, res.body.code]).toEqual([422, "sku_size_conflict"]);
    expect(res.body.lines).toEqual([0, 2]);
    const piece = await confirm("sale", who, [line(id), line(id, { each: "220" })]);
    expect([piece.body.code, piece.body.lines]).toEqual(["sku_size_conflict", [0, 1]]);
    expect(await stock(id)).toBe("0.000");

    const same = await book("sale", who, [line(id), line(id, { each: "0.2", eachUnit: "kg" })]);
    expect(await stock(id)).toBe("-7.200");
    expect(await sizesOf(same.lines[0].product_id)).toHaveLength(1);
  });

  test("only this bill saves no size", async () => {
    const id = await item("kg");
    const bill = await book("sale", party("Once"), [{ ...line(id), save: false }]);
    expect(bill.lines[0]).toMatchObject({ stock_qty: "3.600", stock_factor_source: "manual" });
    expect(await sizesOf(bill.lines[0].product_id)).toEqual([]);
  });

  test("PUT upserts one unit, DELETE removes one or all, the old fields mirror the latest", async () => {
    const id = await item("kg");
    const bill = await book("sale", party("Routes"), [line(id)]);
    const productId = bill.lines[0].product_id;
    const path = `/v1/products/${productId}/spec`;
    const put = (payload: Json) => call("PUT", path, payload);
    const mirror = async () => {
      const [row] = await database.db
        .select({ unit: products.packUnit, qty: products.packQty })
        .from(products)
        .where(eq(products.id, productId));
      return [row?.unit, row?.qty];
    };
    expect(await mirror()).toEqual(["small box", "6.000000"]);

    await Bun.sleep(5);
    const box = await put({ pack_unit: "Box", pack_qty: "2", pack_qty_unit: "kg" });
    expect(box.status).toBe(200);
    expect(box.body).toMatchObject({ pack_unit: "box", pack_qty: "2", pack_qty_unit: "kg" });
    expect(box.body.pack_sizes).toEqual([
      size("box", "2", "kg"),
      size("small box", "6", "pcs", "200", "g"),
    ]);
    expect(await mirror()).toEqual(["box", "2.000000"]);

    await Bun.sleep(5);
    const again = await put({
      pack_unit: "box",
      pack_qty: "8",
      pack_qty_unit: "pcs",
      each_qty: "250",
      each_qty_unit: "g",
    });
    expect(again.body.pack_sizes[0]).toEqual(size("box", "8", "pcs", "250", "g"));
    expect(again.body.pack_sizes).toHaveLength(2);

    for (const bad of [
      { pack_qty: "abc" },
      { each_qty: "250" },
      { each_qty: "0", each_qty_unit: "g" },
      { each_qty: "2", each_qty_unit: "pcs" },
    ]) {
      const res = await put({ pack_unit: "box", pack_qty: "8", pack_qty_unit: "pcs", ...bad });
      expect([res.status, res.body.code]).toEqual([422, "validation_failed"]);
    }
    expect((await call("DELETE", `${path}?pack_unit=`)).status).toBe(422);

    const one = await call("DELETE", `${path}?pack_unit=box`);
    expect(one.body.pack_sizes).toEqual([size("small box", "6", "pcs", "200", "g")]);
    expect(await mirror()).toEqual(["small box", "6.000000"]);
    const all = await call("DELETE", path);
    expect(all.body).toMatchObject({ pack_sizes: [], pack_unit: null });
    expect(await mirror()).toEqual([null, null]);
    // The confirmed bill keeps what it was confirmed with.
    expect(await stock(id)).toBe("-3.600");
  });

  test("another business can't write or remove a size", async () => {
    const id = await item("kg");
    const productId = (await book("sale", party("Mine"), [line(id)])).lines[0].product_id;
    const path = `/v1/products/${productId}/spec`;
    const payload = { pack_unit: "small box", pack_qty: "99", pack_qty_unit: "kg" };
    expect((await call("PUT", path, payload, other)).status).toBe(404);
    expect((await call("DELETE", path, undefined, other)).status).toBe(404);
    expect((await call("DELETE", `${path}?pack_unit=small%20box`, undefined, other)).status).toBe(
      404,
    );
    expect(await sizesOf(productId)).toEqual([size("small box", "6", "pcs", "200", "g")]);
  });
});

// ---- merges ------------------------------------------------------------------------------------------

describe("B10: merging moves sizes", () => {
  test("merged products move their sizes and the kept product wins a clash", async () => {
    const id = await item("kg");
    const who = party("Merge");
    const bill = await book("sale", who, [
      { item: id, desc: "Corn A", qty: "1", unit: "box", size: { qty: "2", unit: "kg" } },
      { item: id, desc: "Corn B", qty: "1", unit: "box", size: { qty: "3", unit: "kg" } },
      { item: id, desc: "Corn B", qty: "1", unit: "small box", size: { qty: "1", unit: "kg" } },
    ]);
    const [keep, gone] = bill.lines.map((l: Json) => l.product_id);
    const payload = { keep_id: keep, merge_ids: [gone], display_name: "Corn A" };
    expect((await call("POST", "/v1/products/merge", payload, other)).status).toBe(404);
    expect(await sizesOf(gone)).toHaveLength(2);

    const merged = await call("POST", "/v1/products/merge", payload);
    expect(merged.status).toBe(200);
    expect(merged.body.pack_sizes).toEqual([size("box", "2", "kg"), size("small box", "1", "kg")]);
    const left = await database.db.execute(
      sql`select 1 from product_pack_specs where product_id = ${gone}`,
    );
    expect([...left]).toEqual([]);
    await replay(id);
    expect(await stock(id)).toBe("-6.000");
    const next = await book("sale", who, [{ item: id, desc: "Corn B", qty: "1", unit: "box" }]);
    expect(next.lines[0].stock_qty).toBe("2.000");
  });

  test("merging parties collapses the same name and moves its sizes", async () => {
    const id = await item("kg");
    const keepParty = party("Flipkart");
    const goneParty = party("Flipkart India");
    const kept = await book("sale", keepParty, [
      { item: id, desc: "Corn", qty: "1", unit: "box", size: { qty: "2", unit: "kg" } },
    ]);
    await book("sale", goneParty, [
      { item: id, desc: "Corn", qty: "1", unit: "box", size: { qty: "3", unit: "kg" } },
      { item: id, desc: "Corn", qty: "1", unit: "small box", size: { qty: "1", unit: "kg" } },
    ]);
    const merged = await call("POST", "/v1/vendors/merge", {
      keep_id: keepParty.id,
      merge_ids: [goneParty.id],
      display_name: keepParty.name,
    });
    expect(merged.status).toBe(200);
    expect(await sizesOf(kept.lines[0].product_id)).toEqual([
      size("box", "2", "kg"),
      size("small box", "1", "kg"),
    ]);
    await replay(id);
    expect(await stock(id)).toBe("-6.000");
  });

  test("a merge does not move lines confirmed before factors were stored", async () => {
    const id = await item("kg");
    const who = party("Old merge");
    const bill = await book("sale", who, [
      { item: id, desc: "Old A", qty: "10", unit: "box", size: { qty: "2", unit: "kg" } },
      { item: id, desc: "Old B", qty: "10", unit: "box", size: { qty: "3", unit: "kg" } },
    ]);
    const [keep, gone] = bill.lines.map((l: Json) => l.product_id);
    await database.db
      .update(billLineItems)
      .set({ stockFactor: null, stockFactorSource: null })
      .where(inArray(billLineItems.productId, [keep, gone]));
    await replay(id);
    expect(await stock(id)).toBe("-50.000");
    const merged = await call("POST", "/v1/products/merge", {
      keep_id: keep,
      merge_ids: [gone],
      display_name: "Old A",
    });
    expect(merged.status).toBe(200);
    await replay(id);
    expect(await stock(id)).toBe("-50.000");
  });
});

// ---- replay and unit change --------------------------------------------------------------------------

describe("B10: replay and unit change use each SKU's size", () => {
  test("lines from before stored factors follow the size of their own unit", async () => {
    const id = await item("kg");
    const bill = await book("sale", party("Legacy"), [
      { item: id, desc: "Corn", qty: "3", unit: "box", size: { qty: "2", unit: "kg" } },
      {
        item: id,
        desc: "Corn",
        qty: "3",
        unit: "small box",
        size: { qty: "6", unit: "pcs", each: "200", eachUnit: "g" },
      },
    ]);
    await database.db
      .update(billLineItems)
      .set({ stockFactor: null, stockFactorSource: null })
      .where(eq(billLineItems.billId, bill.id));
    await replay(id);
    expect(await stock(id)).toBe("-9.600");
  });

  test("switching corn kg to pcs suggests each SKU's own answer, and back", async () => {
    const id = await item("kg");
    const who = party("Flipkart");
    const bill = await book("sale", who, [
      ...flipkartBill(id),
      {
        item: id,
        desc: "Corn jumbo",
        qty: "2",
        unit: "crate",
        size: { qty: "3", unit: "kg", each: "300", eachUnit: "g" },
      },
    ]);
    const [weighed, counted, jumbo] = bill.lines.map((l: Json) => l.product_id);

    const plan = (await call("POST", `${itemPath(id)}/unit-change/preview`, {
      standard_unit: "pcs",
    })) as Json;
    // The small box already says its pieces; each of the others offers its own.
    expect(plan.body.groups).toMatchObject([
      { name: "Corn jumbo", unit: "crate", qty: "2.000", suggested: { qty: "10", unit: "pcs" } },
      { name: BY_WEIGHT, unit: "box", qty: "4.000", suggested: { qty: "8", unit: "pcs" } },
    ]);
    const accept = (groups: Json[]) =>
      groups.map((g) => ({ key: g.key, qty: g.suggested.qty, unit: g.suggested.unit }));
    const inPcs = await call("POST", `${itemPath(id)}/unit-change`, {
      standard_unit: "pcs",
      sizes: accept(plan.body.groups),
    });
    expect(inPcs.status).toBe(200);
    // 32 + 18 + 20
    expect(inPcs.body.master_product.current_stock_weight).toBe("-70.000");
    expect(await sizesOf(weighed)).toEqual([size("box", "8", "pcs", "250", "g")]);
    expect(await sizesOf(counted)).toEqual([size("small box", "6", "pcs", "200", "g")]);
    expect(await sizesOf(jumbo)).toEqual([size("crate", "10", "pcs", "300", "g")]);

    const back = await call("POST", `${itemPath(id)}/unit-change/preview`, { standard_unit: "kg" });
    expect(back.body.groups.map((g: Json) => [g.unit, g.suggested.qty, g.suggested.unit])).toEqual([
      ["crate", "3", "kg"],
      ["small box", "1.2", "kg"],
      ["box", "2", "kg"],
    ]);
    const inKg = await call("POST", `${itemPath(id)}/unit-change`, {
      standard_unit: "kg",
      sizes: accept(back.body.groups),
    });
    expect(inKg.body.master_product.current_stock_weight).toBe("-17.600");
    expect((await lineOf(bill.id)).stock_qty).toBe("8.000");
  });

  test("one question per party, name and unit; each answer stays on that SKU and unit", async () => {
    const id = await item("kg");
    const who = party("Per unit");
    const sized = (unit: string, qty: string): Line => ({
      item: id,
      desc: "Corn",
      qty: "1",
      unit,
      size: { qty, unit: "kg" },
    });
    const first = await book("sale", who, [sized("box", "2"), sized("small box", "1")]);
    await book("sale", who, [sized("box", "2.5")]);
    const plan = await call("POST", `${itemPath(id)}/unit-change/preview`, {
      standard_unit: "pcs",
    });
    expect(plan.body.groups).toMatchObject([
      { unit: "box", line_count: 2, qty: "2.000" },
      { unit: "small box", line_count: 1, qty: "1.000" },
    ]);
    const answers: Record<string, string> = { box: "8", "small box": "4" };
    const changed = await call("POST", `${itemPath(id)}/unit-change`, {
      standard_unit: "pcs",
      sizes: plan.body.groups.map((g: Json) => ({ key: g.key, qty: answers[g.unit], unit: "pcs" })),
    });
    expect(changed.status).toBe(200);
    expect(await sizesOf(first.lines[0].product_id)).toEqual([
      size("box", "8", "pcs"),
      size("small box", "4", "pcs"),
    ]);
  });
});
