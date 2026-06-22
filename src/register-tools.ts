// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Shared tool registration — the single source of truth for all tools, called
// by BOTH the Cloudflare DO (src/index.ts) and the Node server (src/server.ts).
// The two entry points differ in only two things, passed in via `ctx`:
//   - getProps():  the current user's identity   (DO: this.props | Node: per-request auth)
//   - callTool():  the redaction + logging wrapper (DO: buffers to R2 | Node: stdout)
//
// Lifted verbatim from index.ts init() with four mechanical renames:
//   this.server → server   |   this.appEnv → appEnv
//   this.props.acumaticaUsername → ctx.getProps().acumaticaUsername
//   this.callTool(...) → ctx.callTool(...)
//
// Place at: src/register-tools.ts

import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AppEnv, AuthProps } from "./types/acumatica";

import { GETTER_TOOLS, paramsShape, runGetter } from "./tools/getter-registry";
import { handleRunInquiry } from "./tools/generic-inquiries";
import { handleListEntities } from "./tools/entity-list";
import { handleDescribeEntity } from "./tools/entity-schema";
import { handleListGenericInquiries, handleDescribeInquiry } from "./tools/generic-inquiry-discovery";
import { handleClearCache } from "./tools/clear-cache";
import {
  handleSearchSchema,
  handleGetSchemaEntity,
  handleListSchemaEntities,
} from "./tools/schema-discovery";
import { handleExplainGiXml } from "./tools/gi-explain";
import { indexExists, INDEX_KEYS } from "./lib/index-store";

/** The two things that differ between the DO and the Node entry point. */
export interface RegisterCtx {
  /** Current authenticated user for this session/request. */
  getProps: () => AuthProps;
  /** Redaction + logging wrapper around each tool handler. */
  callTool: (
    fn: () => Promise<unknown>,
    toolName?: string,
    params?: Record<string, unknown>
  ) => Promise<{ content: Array<{ type: "text"; text: string }> }>;
}

/**
 * Register every MCP tool on `server`. Async because the schema-knowledge
 * tools are conditionally registered based on whether a schema index exists
 * (absent on the Node self-host until a blob store + index are built, so those
 * three tools simply aren't advertised — the rest work normally).
 */
export async function registerAllTools(
  server: McpServer,
  appEnv: AppEnv,
  ctx: RegisterCtx
): Promise<void> {
  // ── 38 per-entity getter tools (data-driven from the registry) ──
  // Adding a single-record lookup = one entry in GETTER_TOOLS, not a new block.
  for (const spec of GETTER_TOOLS) {
    server.tool(
      spec.name,
      spec.description,
      paramsShape(spec.params),
      async (args: Record<string, string | undefined>) => {
        return ctx.callTool(
          () => runGetter(spec, appEnv, ctx.getProps().acumaticaUsername, args),
          spec.name,
          args
        );
      }
    );
  }

  // ── Utility / discovery tools ───────────────────────────────────
  // These do more than a plain GET (cache, pagination envelope, $metadata
  // parse, cache invalidation), so they stay as dedicated handlers.

  server.tool(
    "acumatica_run_inquiry",
    "Execute a Generic Inquiry (GI) exposed via OData in Acumatica and return filtered results. Use this for custom reports and cross-entity queries. Use acumatica_list_generic_inquiries to discover GI names and acumatica_describe_inquiry to get field schema before calling this tool.",
    {
      inquiryName: z
        .string()
        .describe("Generic Inquiry name as configured in Acumatica (e.g., 'ProjectBudgetSummary'). Names are arbitrary identifiers chosen when the GI was created — use acumatica_list_generic_inquiries to discover available names."),
      filterExpression: z
        .string()
        .optional()
        .describe("OData v3 $filter expression (e.g., \"BranchID eq 'BTC' and Status eq 'Open'\"). For partial match use the BARE boolean function — substringof('needle', Field) (needle comes first), startswith(Field,'prefix'), or endswith(Field,'suffix'). Do NOT append `eq true`: write substringof('needle', Field), NOT substringof('needle', Field) eq true — Acumatica's parser silently returns an empty result set for the `eq true` form. Do NOT use contains() (v4 syntax) or wrap fields in toupper()/tolower() — Acumatica does not support these and returns a 500. Substring matching is case-insensitive, so pass the needle in any casing."),
      topN: z
        .coerce.number()
        .int()
        .min(1)
        .max(1000)
        .default(100)
        .describe("Maximum number of rows to return (default 100, max 1000). Do NOT paginate or make multiple calls to retrieve all records. If results are truncated, ask the user to narrow their query with filterExpression instead."),
      selectFields: z
        .string()
        .optional()
        .describe("Comma-separated field names to return (e.g., 'CustomerID,Balance')"),
    },
    async ({ inquiryName, filterExpression, topN, selectFields }) => {
      return ctx.callTool(
        () => handleRunInquiry(appEnv, ctx.getProps().acumaticaUsername, { inquiryName, filterExpression, topN, selectFields }),
        "acumatica_run_inquiry",
        { inquiryName, filterExpression, topN, selectFields }
      );
    }
  );

  server.tool(
    "acumatica_list_entities",
    "List or search any Acumatica entity in the contract-based Default endpoint with filtering, sorting, and field selection. Use this to find records matching criteria (e.g., open invoices over $10,000, customers in a state, stock items below reorder point) or to look up an ID by name when calling an acumatica_get_* tool. IMPORTANT: Always pass filterExpression to scope queries — never retrieve all records from large entities (JournalTransaction, Invoice, Bill, Payment, etc.). Do NOT paginate by making multiple calls to fetch all data — if the response is truncated, ask the user to narrow their filter. Auth/role metadata entities (User, UserRole, Role) are intentionally blocked and will return an error. To discover available entity names, use the entityName from any acumatica_get_* tool, or call acumatica_describe_entity to verify a candidate name. NOTE: some complex document entities (PurchaseOrder, PhysicalInventoryCount, Shipment) cannot be server-side $filtered except by their key field — a broad/non-key filter (including substringof) either errors with a CannotOptimizeException or silently returns an empty set even when matching records exist. On these, filter by the key field for a single record (e.g. OrderNbr/ShipmentNbr eq '<value>' with topN=1), and use a Generic Inquiry (acumatica_run_inquiry) for any broad search.",
    {
      entityName: z
        .string()
        .describe("Acumatica entity name (e.g., 'Customer', 'Invoice', 'SalesOrder', 'StockItem'). Bare entity name only — do not include a 'Default/' path prefix."),
      filterExpression: z
        .string()
        .optional()
        .describe("OData v3 $filter expression (e.g., \"Status eq 'Open' and Amount gt 10000\", \"CustomerClass eq 'LOCAL'\", \"Date gt datetimeoffset'2026-01-01'\"). For partial match use the BARE boolean function — substringof('needle', Field) (needle comes first), startswith(Field,'prefix'), or endswith(Field,'suffix'). Do NOT append `eq true`: write substringof('needle', Field), NOT substringof('needle', Field) eq true — Acumatica's parser silently returns an empty result set for the `eq true` form. Do NOT use contains() (v4 syntax) or wrap fields in toupper()/tolower() — Acumatica does not support these and returns a 500. Substring matching is case-insensitive, so pass the needle in any casing."),
      topN: z
        .coerce.number()
        .int()
        .min(1)
        .max(1000)
        .default(100)
        .describe("Maximum number of rows to return (default 100, max 1000). Do NOT paginate or make multiple calls to retrieve all records. If results are truncated, ask the user to narrow their query with filterExpression instead."),
      selectFields: z
        .string()
        .optional()
        .describe("Comma-separated field names to return (e.g., 'CustomerID,CustomerName,Status'). Some entities reject $select on certain fields and 500; the tool auto-retries without $select and returns a warning if that happens."),
      orderBy: z
        .string()
        .optional()
        .describe("OData $orderby expression (e.g., 'Amount desc', 'Date asc', 'CustomerName asc')"),
      expand: z
        .string()
        .optional()
        .describe("Comma-separated sub-entities to include (e.g., 'Details', 'MainContact,BillingContact'). Single-level only — nested paths like 'Details/Tax' or 'MainContact/UserInfo' are rejected. To pull deeper detail, call the matching acumatica_get_* tool on the related record."),
    },
    async ({ entityName, filterExpression, topN, selectFields, orderBy, expand }) => {
      return ctx.callTool(
        () => handleListEntities(appEnv, ctx.getProps().acumaticaUsername, { entityName, filterExpression, topN, selectFields, orderBy, expand }),
        "acumatica_list_entities",
        { entityName, filterExpression, topN, selectFields, orderBy, expand }
      );
    }
  );

  server.tool(
    "acumatica_describe_entity",
    "Describe the fields and structure of any Acumatica entity. Call this before acumatica_list_entities to discover available field names, types, and sub-entities for filtering, sorting, and selection. Schemas are cached for 24 hours — if an Acumatica administrator just added a custom field or modified the entity, call acumatica_clear_cache (target='schema:EntityName') first.",
    {
      entityName: z
        .string()
        .describe("Acumatica entity name (e.g., 'Customer', 'Invoice', 'SalesOrder', 'StockItem')"),
    },
    async ({ entityName }) => {
      return ctx.callTool(
        () => handleDescribeEntity(appEnv, ctx.getProps().acumaticaUsername, { entityName }),
        "acumatica_describe_entity",
        { entityName }
      );
    }
  );

  server.tool(
    "acumatica_list_generic_inquiries",
    "List all Generic Inquiries (GIs) exposed via OData in Acumatica. Returns inquiry names. Use this to discover available GI names before calling acumatica_run_inquiry or acumatica_describe_inquiry.",
    {
      titleFilter: z
        .string()
        .optional()
        .describe("Optional partial name match to narrow results (case-insensitive contains)."),
      topN: z
        .coerce.number()
        .int()
        .min(1)
        .max(1000)
        .default(200)
        .describe("Maximum number of GIs to return (default 200, max 1000)"),
    },
    async ({ titleFilter, topN }) => {
      return ctx.callTool(
        () => handleListGenericInquiries(appEnv, ctx.getProps().acumaticaUsername, { titleFilter, topN }),
        "acumatica_list_generic_inquiries",
        { titleFilter, topN }
      );
    }
  );

  server.tool(
    "acumatica_describe_inquiry",
    "Returns the field schema for a Generic Inquiry (GI) exposed via OData. Field names and types are inferred from a single live sample row — types may be approximate (e.g. a column that is null in the sample reports as 'unknown'), and a GI that returns no rows yields an empty field list. Use this before calling acumatica_run_inquiry to know which fields are available for filtering and selection. For authoritative entity schemas (not GIs), use acumatica_describe_entity instead.",
    {
      inquiryName: z
        .string()
        .describe("Generic Inquiry name as configured in Acumatica (e.g., 'ProjectBudgetSummary'). Use acumatica_list_generic_inquiries to discover names."),
    },
    async ({ inquiryName }) => {
      return ctx.callTool(
        () => handleDescribeInquiry(appEnv, ctx.getProps().acumaticaUsername, { inquiryName }),
        "acumatica_describe_inquiry",
        { inquiryName }
      );
    }
  );

  server.tool(
    "acumatica_clear_cache",
    "Clear cached metadata (entity schemas, GI lists, GI field schemas). Use when an Acumatica administrator has changed customizations and cached schema data is stale. With no arguments, clears all cached metadata.",
    {
      target: z
        .string()
        .optional()
        .describe(
          "What to clear. Accepted values:\n" +
            "  - omitted        → clear everything\n" +
            "  - 'schemas'      → clear all entity schemas (bulk)\n" +
            "  - 'gi'           → clear the GI list + OData $metadata (bulk)\n" +
            "  - 'schema:<EntityName>'    → clear one entity schema (e.g. 'schema:Customer')\n" +
            "  - 'gi_schema:<InquiryName>' → clear one GI's inferred field schema (e.g. 'gi_schema:ProjectBudgetSummary')\n" +
            "Other strings are rejected. Note 'schemas' (plural, bulk) vs 'schema:Foo' (singular, specific)."
        ),
    },
    async ({ target }) => {
      return ctx.callTool(
        () => handleClearCache(appEnv, target),
        "acumatica_clear_cache",
        { target }
      );
    }
  );

  // ── Schema-knowledge tools ────────────────────────────────
  // Offline catalog/search over the schema index built from swagger.json
  // (scripts/build-schema-index.mjs → INDEX_STORE blob). No tenant round-trip.
  // Registered only when the schema index is present, so a deploy without a
  // built index simply doesn't advertise tools that would error. On the Node
  // self-host, appEnv.indexStore is undefined in Phase 4, so indexExists()
  // returns false and these three stay off — by design.
  if (await indexExists(appEnv, INDEX_KEYS.schema)) {
    server.tool(
      "acumatica_search_schema",
      "Search the Acumatica entity catalog (contract/OData API schema) by name/keyword and/or find which entities contain a given field. Use this to discover the right entity and its shape when building integrations or queries — it answers offline from your instance's API schema, with no record query. For authoritative live per-entity detail (including custom fields), follow up with acumatica_describe_entity.",
      {
        query: z
          .string()
          .optional()
          .describe("Entity name or keyword (e.g. 'tax', 'salesorder', 'inventory'). Matches entity names and module tags."),
        field: z
          .string()
          .optional()
          .describe("A field name to locate (e.g. 'CustomerID', 'TaxZoneID'). Returns entities containing a matching field. Partial matches allowed."),
        topN: z
          .coerce.number()
          .int()
          .min(1)
          .max(500)
          .default(25)
          .describe("Maximum number of matching entities to return (default 25)."),
      },
      async ({ query, field, topN }) => {
        return ctx.callTool(
          () => handleSearchSchema(appEnv, { query, field, topN }),
          "acumatica_search_schema",
          { query, field, topN }
        );
      }
    );

    server.tool(
      "acumatica_get_schema_entity",
      "Return the full schema for one Acumatica entity from the offline catalog: fields (name + type), available actions, and expandable sub-entities ($expand targets). Fast and tenant-free — use it to learn an entity's shape before calling acumatica_list_entities or an acumatica_get_* tool. Use acumatica_describe_entity instead when you need the authoritative live schema (e.g. to confirm a just-added custom field).",
      {
        entityName: z
          .string()
          .describe("Entity name (e.g. 'SalesOrder', 'Customer', 'StockItem'). Use acumatica_search_schema to find the exact name."),
      },
      async ({ entityName }) => {
        return ctx.callTool(
          () => handleGetSchemaEntity(appEnv, { entityName }),
          "acumatica_get_schema_entity",
          { entityName }
        );
      }
    );

    server.tool(
      "acumatica_list_schema_entities",
      "List the Acumatica entity catalog from the offline schema index, optionally filtered by a name/module prefix. Use this to browse what entities exist. Returns names + field counts; call acumatica_get_schema_entity for detail.",
      {
        namespace: z
          .string()
          .optional()
          .describe("Optional name/module prefix to filter by (e.g. 'Sales', 'Project', 'Inventory'). Omit to list everything."),
        topN: z
          .coerce.number()
          .int()
          .min(1)
          .max(500)
          .default(200)
          .describe("Maximum number of entities to return (default 200)."),
      },
      async ({ namespace, topN }) => {
        return ctx.callTool(
          () => handleListSchemaEntities(appEnv, { namespace, topN }),
          "acumatica_list_schema_entities",
          { namespace, topN }
        );
      }
    );
  }

  // Stateless GI XML explainer — no index, no tenant call, always available.
  server.tool(
    "acumatica_explain_gi_xml",
    "Summarize the structure of a Generic Inquiry definition XML (as exported from the GI editor, SM208000): tables joined, relations, parameters, filters, grouping/sorting, and output columns. Paste the GI XML to understand an existing inquiry's design. This is a reading aid that parses the pasted XML — it does not query Acumatica or validate the GI.",
    {
      xml: z
        .string()
        .describe("The Generic Inquiry definition XML to summarize (paste the full export)."),
    },
    async ({ xml }) => {
      return ctx.callTool(
        () => handleExplainGiXml({ xml }),
        "acumatica_explain_gi_xml",
        { xmlLength: xml?.length ?? 0 }
      );
    }
  );
}
