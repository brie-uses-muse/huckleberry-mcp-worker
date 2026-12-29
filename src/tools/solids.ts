import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { Huckleberry, dbl } from "../huckleberry";
import { intervalId } from "../firestore";
import { isoToTimestamp, timestampToLocalIso } from "../tz";
import { ok } from "./util";

/**
 * Solids meals are feed intervals with mode "solids". Each food in the meal
 * references an existing catalog entry: a curated food from the Firebase
 * Storage catalog, or a custom food under types/{childUid}/custom. The meal
 * row denormalises the food name into `created_name`, so history reads do not
 * need the catalog.
 */

const REACTION = z.enum(["LOVED", "MEH", "HATED", "ALLERGIC"]);
type Reaction = z.infer<typeof REACTION>;

const CURATED_FOODS_BUCKET = "simpleintervals.appspot.com";
const CURATED_FOODS_OBJECT = "foods/fooddb.json";

interface CuratedFood {
  id: string;
  name: string;
  source: string;
  aka?: string[];
  is_common_allergen?: boolean;
  is_high_choking_hazard?: boolean;
  recommended_age_to_start?: number;
  rank?: number;
  [key: string]: unknown;
}

export function registerSolidsTools(server: McpServer, hb: Huckleberry) {
  server.registerTool(
    "list_solids_curated_foods",
    {
      description:
        "List the curated solids food catalog. Use query to search by name " +
        "(the full catalog is large); results are ordered by the app's rank. " +
        "Pass a food's id, source and name to log_solids.",
      inputSchema: z.object({
        query: z
          .string()
          .optional()
          .describe("Case-insensitive substring match on name and aliases"),
        limit: z.number().int().positive().max(500).default(50),
      }),
    },
    async ({ query, limit }) => {
      const payload = await hb.db.getStorageJson(
        CURATED_FOODS_BUCKET,
        CURATED_FOODS_OBJECT,
      );

      if (!payload || typeof payload !== "object") {
        throw new Error("Unexpected curated foods payload shape");
      }

      let foods = Object.values(payload as Record<string, unknown>).filter(
        (f): f is CuratedFood =>
          !!f &&
          typeof f === "object" &&
          typeof (f as CuratedFood).id === "string" &&
          typeof (f as CuratedFood).name === "string",
      );

      foods.sort((a, b) => {
        const rankA = a.rank ?? Number.POSITIVE_INFINITY;
        const rankB = b.rank ?? Number.POSITIVE_INFINITY;
        return rankA - rankB || a.name.localeCompare(b.name);
      });

      const total = foods.length;

      if (query) {
        const needle = query.toLowerCase();
        foods = foods.filter(
          (f) =>
            f.name.toLowerCase().includes(needle) ||
            (f.aka ?? []).some((alias) =>
              alias.toLowerCase().includes(needle),
            ),
        );
      }

      return ok({
        total_in_catalog: total,
        matched: foods.length,
        returned: Math.min(foods.length, limit),
        foods: foods.slice(0, limit).map((f) => ({
          id: f.id,
          name: f.name,
          source: "curated",
          aka: f.aka ?? [],
          is_common_allergen: f.is_common_allergen ?? null,
          is_high_choking_hazard: f.is_high_choking_hazard ?? null,
          recommended_age_to_start: f.recommended_age_to_start ?? null,
        })),
      });
    },
  );

  server.registerTool(
    "list_solids_custom_foods",
    {
      description:
        "List the child's custom solids foods. Pass a food's id, source and " +
        "name to log_solids.",
      inputSchema: z.object({
        child_uid: z.string(),
        include_archived: z.boolean().default(false),
      }),
    },
    async ({ child_uid, include_archived }) => {
      await hb.validateChild(child_uid);

      const docs = await hb.db.runQuery(`types/${child_uid}`, "custom", [
        { field: "type", op: "EQUAL", value: "solids" },
      ]);

      const foods = docs
        .filter((d) => include_archived || !d.archived)
        .sort((a, b) =>
          String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")),
        )
        .map((d) => ({
          id: (d.id as string) ?? d.__id,
          name: d.name as string,
          source: "custom",
          archived: Boolean(d.archived),
          created_at: (d.created_at as string) ?? null,
          updated_at: (d.updated_at as string) ?? null,
        }));

      return ok(foods);
    },
  );

  server.registerTool(
    "create_solids_custom_food",
    {
      description:
        "Create a custom solids food for the child, for foods missing from " +
        "the curated catalog. Returns the new food, ready for log_solids.",
      inputSchema: z.object({
        child_uid: z.string(),
        name: z.string(),
      }),
    },
    async ({ child_uid, name }) => {
      await hb.validateChild(child_uid);

      const foodName = name.trim();
      if (!foodName) throw new Error("Custom food name must be non-empty");

      const nowIso = new Date().toISOString();
      const foodId = crypto.randomUUID();

      await hb.db.updateDoc(`types/${child_uid}`, {
        "available_types.solids": true,
      });

      await hb.db.setDoc(`types/${child_uid}/custom/${foodId}`, {
        created_at: nowIso,
        updated_at: nowIso,
        name: foodName,
        archived: false,
        id: foodId,
        type: "solids",
        image: "",
        source: "custom",
      });

      return ok({
        success: true,
        message: `Custom food '${foodName}' created for child ${child_uid}`,
        food: { id: foodId, name: foodName, source: "custom" },
      });
    },
  );

  server.registerTool(
    "log_solids",
    {
      description:
        "Log a solids meal. Each food must reference an existing catalog " +
        "entry from list_solids_curated_foods or list_solids_custom_foods " +
        "(id, source, name). Reactions are LOVED, MEH, HATED or ALLERGIC, " +
        "per food or once for the whole meal. Supports retroactive logging " +
        "via the timestamp argument.",
      inputSchema: z.object({
        child_uid: z.string(),
        foods: z
          .array(
            z.object({
              id: z.string(),
              source: z.enum(["curated", "custom"]),
              name: z.string(),
              amount: z
                .union([z.string(), z.number()])
                .optional()
                .describe('Optional amount, e.g. "1/2 cup" or 30'),
              reaction: REACTION.optional(),
              notes: z.string().optional(),
            }),
          )
          .min(1),
        reaction: REACTION.optional().describe(
          "Meal-level reaction, applied to foods without their own",
        ),
        notes: z.string().optional(),
        timestamp: z
          .string()
          .optional()
          .describe("ISO datetime; defaults to now"),
      }),
    },
    async ({ child_uid, foods, reaction, notes, timestamp }) => {
      await hb.validateChild(child_uid);

      const now = hb.nowSec();
      const startTs = timestamp ? isoToTimestamp(timestamp, hb.tz) : now;
      const id = intervalId(now * 1000);

      const foodsMap: Record<string, unknown> = {};
      const reactions: Partial<Record<Reaction, boolean>> = {};

      foods.forEach((food, index) => {
        const foodName = food.name.trim();
        if (!foodName) throw new Error("Food name must be non-empty");
        if (!food.id.trim()) throw new Error("Food id must be non-empty");

        const foodReaction = food.reaction ?? reaction;
        const entry: Record<string, unknown> = {
          id: food.id,
          source: food.source,
          created_name: foodName,
          order: dbl(index),
        };
        if (food.amount != null) {
          entry.amount =
            typeof food.amount === "number" ? dbl(food.amount) : food.amount;
        }
        // The app records an allergic reaction as a boolean flag on the
        // food, not as a reaction value; the meal-level reactions map still
        // carries the ALLERGIC key.
        if (foodReaction === "ALLERGIC") entry.allergic = true;
        else if (foodReaction) entry.reaction = foodReaction;
        if (food.notes) entry.notes = food.notes;

        foodsMap[food.id] = entry;
        if (foodReaction) reactions[foodReaction] = true;
      });

      const interval: Record<string, unknown> = {
        mode: "solids",
        start: dbl(startTs),
        lastUpdated: dbl(now),
        offset: hb.offset(),
        foods: foodsMap,
        tz: hb.tz,
      };
      if (Object.keys(reactions).length > 0) interval.reactions = reactions;
      if (notes) interval.notes = notes;

      await hb.db.setDoc(`feed/${child_uid}/intervals/${id}`, interval);

      // Repoint prefs.lastSolid only when this meal is the newest one, so a
      // retroactive log does not make an old meal look like the latest.
      const feedDoc = await hb.db.getDoc(`feed/${child_uid}`);
      const prefs = (feedDoc?.prefs as Record<string, any>) ?? {};
      const existingStart = prefs.lastSolid?.start;

      if (existingStart == null || startTs >= Number(existingStart)) {
        const lastSolid: Record<string, unknown> = {
          mode: "solids",
          start: dbl(startTs),
          foods: foodsMap,
          offset: hb.offset(),
        };
        if (Object.keys(reactions).length > 0) {
          lastSolid.reactions = reactions;
        }
        if (notes) lastSolid.notes = notes;

        await hb.db.updateDoc(`feed/${child_uid}`, {
          "prefs.lastSolid": lastSolid,
          "prefs.timestamp": { seconds: dbl(now) },
          "prefs.local_timestamp": dbl(now),
        });
      }

      return ok({
        success: true,
        message: `Solids logged for child ${child_uid}: ${foods
          .map((f) => f.name)
          .join(", ")}`,
        foods: foods.map((f) => f.name),
        reactions: Object.keys(reactions),
        timestamp: timestampToLocalIso(startTs, hb.tz),
        interval_id: id,
      });
    },
  );

  server.registerTool(
    "get_solids_history",
    {
      description:
        "Get solids meal history for a child. Dates are YYYY-MM-DD and " +
        "inclusive on both ends; start_date defaults to 7 days ago and " +
        "end_date to now. The interval_id deletes via delete_record type 'feed'.",
      inputSchema: z.object({
        child_uid: z.string(),
        start_date: z.string().optional(),
        end_date: z.string().optional(),
      }),
    },
    async ({ child_uid, start_date, end_date }) => {
      await hb.validateChild(child_uid);

      const { start, end } = hb.resolveRange(start_date, end_date, 7);
      const intervals = await hb.getIntervals(
        "feed",
        child_uid,
        "intervals",
        start,
        end,
      );

      const result = intervals
        .filter((i) => i.mode === "solids")
        .map((i) => {
          const foods = i.foods as Record<string, any> | undefined;
          const reactions = i.reactions as Record<string, any> | undefined;

          return {
            interval_id: i.__id,
            start_time: timestampToLocalIso(i.start as number, hb.tz),
            foods: foods
              ? Object.values(foods)
                  .sort(
                    (a, b) => Number(a?.order ?? 0) - Number(b?.order ?? 0),
                  )
                  .map((f) => ({
                    id: f?.id ?? null,
                    name: f?.created_name ?? f?.name ?? "unknown",
                    source: f?.source ?? null,
                    amount: f?.amount ?? null,
                    reaction: f?.allergic
                      ? "ALLERGIC"
                      : (f?.reaction ?? null),
                    notes: f?.notes ?? null,
                  }))
              : [],
            reactions: reactions ? Object.keys(reactions) : [],
            notes: (i.notes as string) || null,
            is_multi_entry: i.__multi,
          };
        });

      return ok(result);
    },
  );
}
