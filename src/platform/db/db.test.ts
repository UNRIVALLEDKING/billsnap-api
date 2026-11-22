import { describe, expect, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import journal from "../../../drizzle/meta/_journal.json";
import { TEST_DATABASE_URL, testDatabase, withRollback } from "../../../test/setup";
import { newId } from "../../shared/ids";
import { runMigrations } from "./migrate";

describe("database (integration)", () => {
  test("extensions from migration 0000 are installed", async () => {
    const { sql: pg } = await testDatabase();
    const rows =
      await pg`select extname from pg_extension where extname in ('pg_trgm','citext','pg_stat_statements')`;
    expect(rows.map((r) => r.extname).sort()).toEqual(["citext", "pg_stat_statements", "pg_trgm"]);
  });

  test("withRollback leaves nothing behind", async () => {
    await withRollback(async ({ db }) => {
      await db.execute(sql`create table rollback_probe (id int)`);
      await db.execute(sql`insert into rollback_probe values (1)`);
    });
    const { sql: pg } = await testDatabase();
    const [row] = await pg`select to_regclass('public.rollback_probe') as t`;
    expect(row?.t).toBeNull();
  });

  test("tx commits on success and rolls back on throw", async () => {
    const database = await testDatabase();
    await database.sql`create table if not exists tx_probe (id int)`;
    await database.sql`truncate tx_probe`;
    await database.tx(async ({ sql: t }) => {
      await t`insert into tx_probe values (1)`;
    });
    await database
      .tx(async ({ sql: t }) => {
        await t`insert into tx_probe values (2)`;
        throw new Error("boom");
      })
      .catch(() => {});
    const rows = await database.sql`select id from tx_probe`;
    expect(rows.map((r) => r.id)).toEqual([1]);
    await database.sql`drop table tx_probe`;
  });

  test("migrations are idempotent and safe to run concurrently on a fresh database", async () => {
    const name = `billdrop_mig_${Date.now()}`;
    const admin = postgres(TEST_DATABASE_URL, { max: 1 });
    const url = new URL(TEST_DATABASE_URL);
    url.pathname = `/${name}`;
    try {
      await admin.unsafe(`create database ${name}`);
      await Promise.all([
        runMigrations(url.toString()),
        runMigrations(url.toString()),
        runMigrations(url.toString()),
      ]);
      await runMigrations(url.toString());
      const fresh = postgres(url.toString(), { max: 1 });
      const applied = await fresh`select count(*)::int as n from drizzle.__drizzle_migrations`;
      await fresh.end();
      expect(applied[0]?.n).toBe(journal.entries.length);
    } finally {
      await admin.unsafe(`drop database if exists ${name} with (force)`);
      await admin.end();
    }
  });

  test("pack sizes are backfilled from rows in the shape of migration 0005", async () => {
    const name = `billdrop_backfill_${Date.now()}`;
    const admin = postgres(TEST_DATABASE_URL, { max: 1 });
    const url = new URL(TEST_DATABASE_URL);
    url.pathname = `/${name}`;
    const folder = await mkdtemp(join(tmpdir(), "billdrop-drizzle-"));
    try {
      await admin.unsafe(`create database ${name}`);
      // The schema production has: the migrations up to 0005.
      await cp(resolve(import.meta.dir, "../../../drizzle"), folder, { recursive: true });
      const old = { ...journal, entries: journal.entries.filter((e) => e.idx <= 5) };
      await Bun.write(join(folder, "meta/_journal.json"), JSON.stringify(old));
      const db = postgres(url.toString(), { max: 1, onnotice: () => {} });
      try {
        await migrate(drizzle(db), { migrationsFolder: folder });
        const [user, business, vendor] = [newId(), newId(), newId()];
        const [boxed, plain, half, kept, merged] = [newId(), newId(), newId(), newId(), newId()];
        await db`insert into users (id, name, email) values (${user}, 'U', 'u@test.local')`;
        await db`insert into businesses (id, name, created_by) values (${business}, 'B', ${user})`;
        await db`insert into vendors (id, business_id, display_name, name_norm)
          values (${vendor}, ${business}, 'Flipkart', 'flipkart')`;
        for (const [id, unit, qty, qtyUnit, mergedInto] of [
          [boxed, "Box", "200", "g", null],
          [plain, null, null, null, null],
          [half, "box", "2", null, null],
          [kept, "pcs", "0.25", "kg", null],
          [merged, "crate", "9", "kg", kept],
        ] as const) {
          await db`insert into products
            (id, business_id, vendor_id, display_name, name_norm, pack_unit, pack_qty, pack_qty_unit, merged_into_id)
            values (${id}, ${business}, ${vendor}, ${id}, ${id}, ${unit}, ${qty}, ${qtyUnit}, ${mergedInto})`;
        }

        await runMigrations(url.toString());

        const sizes = await db`select * from product_pack_specs order by pack_unit`;
        expect(sizes.map((r) => ({ ...r, updated_at: r.updated_at != null }))).toEqual(
          [
            [boxed, "box", "200.000000", "g"],
            [kept, "pcs", "0.250000", "kg"],
          ].map(([product_id, pack_unit, pack_qty, pack_qty_unit]) => ({
            product_id,
            business_id: business,
            pack_unit,
            pack_qty,
            pack_qty_unit,
            each_qty: null,
            each_qty_unit: null,
            updated_at: true,
          })),
        );
        // The old columns stay for the image still running during a deploy.
        const [row] = await db`select pack_qty from products where id = ${boxed}`;
        expect(row?.pack_qty).toBe("200.000000");
      } finally {
        await db.end();
      }
    } finally {
      await rm(folder, { recursive: true, force: true });
      await admin.unsafe(`drop database if exists ${name} with (force)`);
      await admin.end();
    }
  });
});
