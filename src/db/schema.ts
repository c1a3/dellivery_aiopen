import {
  pgTable,
  text,
  integer,
  boolean,
  timestamp,
  jsonb,
  doublePrecision,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export const shipments = pgTable(
  "shipments",
  {
    // Composite key string `${tenantHash}:${awb}` isolates tenants that share an AWB.
    id: text("id").primaryKey(),
    tenantHash: text("tenant_hash").notNull().default("default"),
    awb: text("awb").notNull(),
    ndrId: text("ndr_id").notNull(),
    brand: text("brand").notNull(),
    reasonCode: text("reason_code").notNull(),
    courierRemark: text("courier_remark"),
    attemptNo: integer("attempt_no").notNull().default(1),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }),
    paymentMode: text("payment_mode").notNull().default("COD"),
    codAmount: integer("cod_amount").notNull().default(0),
    customerName: text("customer_name").notNull(),
    customerPhone: text("customer_phone").notNull(),
    preferredLanguage: text("preferred_language"),
    addressLine1: text("address_line1").notNull(),
    addressCity: text("address_city").notNull(),
    addressPincode: text("address_pincode").notNull(),
    itemsJson: jsonb("items_json").notNull().default([]),
    tmsStatus: text("tms_status").notNull().default("open"),
    optedOut: boolean("opted_out").notNull().default(false),
    source: text("source").notNull().default("ops"), // 'ops' | 'eval' | 'webhook'
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("shipments_tenant_awb_idx").on(table.tenantHash, table.awb),
    index("shipments_awb_idx").on(table.awb),
    index("shipments_reason_idx").on(table.reasonCode),
    index("shipments_brand_idx").on(table.brand),
    index("shipments_status_idx").on(table.tmsStatus),
  ]
);

export const conversations = pgTable(
  "conversations",
  {
    id: text("id").primaryKey(),
    shipmentId: text("shipment_id")
      .notNull()
      .references(() => shipments.id, { onDelete: "cascade" }),
    tenantHash: text("tenant_hash").notNull().default("default"),
    awb: text("awb").notNull(),
    source: text("source").notNull().default("ops"), // 'ops' | 'eval'
    language: text("language").notNull().default("en"), // 'en' | 'hinglish' | 'hi' | 'ta'
    // OPEN -> AWAITING_CONFIRM -> RESOLVED | RTO_CONFIRMED | OPTED_OUT | CLOSED_POLITELY | HANDOFF
    state: text("state").notNull().default("OPEN"),
    outcomeAction: text("outcome_action"),
    pendingActionJson: jsonb("pending_action_json"),
    humanTakeover: boolean("human_takeover").notNull().default(false),
    reminderSentAt: timestamp("reminder_sent_at", { withTimezone: true }),
    voiceRescueTriggeredAt: timestamp("voice_rescue_triggered_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    // Encrypted per-conversation TMS API key (eval hooks pass dynamic tenant keys).
    // Never select or return this column in client API responses.
    tmsApiKeyEnc: text("tms_api_key_enc"),
    totalInputTokens: integer("total_input_tokens").notNull().default(0),
    totalOutputTokens: integer("total_output_tokens").notNull().default(0),
    estimatedCostInr: doublePrecision("estimated_cost_inr").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("conversations_shipment_idx").on(table.shipmentId),
    index("conversations_awb_idx").on(table.awb),
    index("conversations_state_idx").on(table.state),
    index("conversations_source_idx").on(table.source),
  ]
);

export const messages = pgTable(
  "messages",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    sender: text("sender").notNull(), // 'customer' | 'agent' | 'ops' | 'system'
    text: text("text").notNull(),
    maskedText: text("masked_text"),
    provider: text("provider"), // 'deterministic' | 'gemini' | 'groq' | 'human'
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("messages_conv_created_idx").on(table.conversationId, table.createdAt)]
);

export const timelineEvents = pgTable(
  "timeline_events",
  {
    id: text("id").primaryKey(),
    shipmentId: text("shipment_id")
      .notNull()
      .references(() => shipments.id, { onDelete: "cascade" }),
    tenantHash: text("tenant_hash").notNull().default("default"),
    awb: text("awb").notNull(),
    conversationId: text("conversation_id"),
    eventType: text("event_type").notNull(),
    summary: text("summary").notNull(),
    metadataJson: jsonb("metadata_json").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("timeline_shipment_created_idx").on(table.shipmentId, table.createdAt),
    index("timeline_conv_idx").on(table.conversationId),
  ]
);

// Outbox table: row + deterministic idempotency_key are persisted BEFORE any TMS write POST.
export const tmsWrites = pgTable(
  "tms_writes",
  {
    id: text("id").primaryKey(),
    idempotencyKey: text("idempotency_key").notNull(),
    shipmentId: text("shipment_id")
      .notNull()
      .references(() => shipments.id, { onDelete: "cascade" }),
    tenantHash: text("tenant_hash").notNull().default("default"),
    awb: text("awb").notNull(),
    conversationId: text("conversation_id"),
    action: text("action").notNull(), // 'reattempt' | 'address' | 'payment-mode' | 'rto' | 'opt-out'
    endpoint: text("endpoint").notNull(),
    payloadJson: jsonb("payload_json").notNull(),
    status: text("status").notNull().default("PENDING"), // 'PENDING' | 'SUCCEEDED' | 'FAILED'
    attempts: integer("attempts").notNull().default(0),
    lastHttpStatus: integer("last_http_status"),
    lastError: text("last_error"),
    responseJson: jsonb("response_json"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("tms_writes_tenant_idem_idx").on(table.tenantHash, table.idempotencyKey),
    index("tms_writes_shipment_idx").on(table.shipmentId),
  ]
);

export const pincodeCache = pgTable("pincode_cache", {
  pincode: text("pincode").primaryKey(),
  serviceable: boolean("serviceable").notNull(),
  city: text("city"),
  state: text("state"),
  rawJson: jsonb("raw_json").notNull().default({}),
  checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
});

export const brandConfigs = pgTable("brand_configs", {
  brand: text("brand").primaryKey(),
  tone: text("tone").notNull().default("warm_concise"),
  allowedActions: jsonb("allowed_actions").$type<string[]>().notNull(),
  languages: jsonb("languages").$type<string[]>().notNull(),
  allowPrepaid: boolean("allow_prepaid").notNull().default(true),
  maxReattemptDays: integer("max_reattempt_days").notNull().default(3),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const evalRuns = pgTable("eval_runs", {
  id: text("id").primaryKey(),
  totalCases: integer("total_cases").notNull(),
  passedCases: integer("passed_cases").notNull(),
  accuracyPct: doublePrecision("accuracy_pct").notNull(),
  totalCostInr: doublePrecision("total_cost_inr").notNull(),
  costPerRescuedInr: doublePrecision("cost_per_rescued_inr").notNull(),
  breakdownJson: jsonb("breakdown_json").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
