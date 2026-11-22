CREATE TABLE "product_pack_specs" (
	"product_id" uuid NOT NULL,
	"business_id" uuid NOT NULL,
	"pack_unit" text NOT NULL,
	"pack_qty" numeric(14, 6) NOT NULL,
	"pack_qty_unit" text NOT NULL,
	"each_qty" numeric(14, 6),
	"each_qty_unit" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_pack_specs_pk" PRIMARY KEY("product_id","pack_unit")
);
--> statement-breakpoint
ALTER TABLE "product_pack_specs" ADD CONSTRAINT "product_pack_specs_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_pack_specs" ADD CONSTRAINT "product_pack_specs_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "product_pack_specs_business_idx" ON "product_pack_specs" USING btree ("business_id");