import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  ACTIVITY_MODES,
  DELETE_FIELD,
  Huckleberry,
  TRACKERS,
  TrackerType,
  dbl,
} from "../huckleberry";
import { BOTTLE_TYPES } from "./feeding";
import { isoToTimestamp, timestampToLocalIso } from "../tz";
import { ok } from "./util";

const RECORD_TYPES = [
  "sleep",
  "feed",
  "diaper",
  "growth",
  "pump",
  "medicine",
  "temperature",
  "activity",
] as const;

/**
 * update_record has no reference implementation; it writes the same fields
 * the log tools write, addressed by segment path so batched ("multi")
 * entries work too, then repoints prefs.last* via the same refresh
 * delete_record uses. Only whitelisted fields per record kind are accepted;
 * anything else is refused rather than guessed at.
 */

type FieldUpdate = { segments: string[]; value: unknown };

const AMOUNT_SCALE: Record<string, number> = {
  little: 0,
  medium: 50,
  big: 100,
};

function fail(message: string): never {
  throw new Error(message);
}

function asNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail(`${field} must be a finite number`);
  }
  return value as number;
}

function asNonNegative(value: unknown, field: string): number {
  const n = asNumber(value, field);
  if (n < 0) fail(`${field} must be non-negative`);
  return n;
}

function asEnum(
  value: unknown,
  field: string,
  allowed: readonly string[],
): string {
  if (typeof value !== "string" || !allowed.includes(value)) {
    fail(`${field} must be one of: ${allowed.join(", ")}`);
  }
  return value as string;
}

export function registerRecordTools(server: McpServer, hb: Huckleberry) {
  server.registerTool(
    "delete_record",
    {
      description:
        "Permanently delete one logged record. Pass the interval_id reported by " +
        "the matching history tool (get_sleep_history, get_feeding_history, " +
        "get_diaper_history, get_growth_history, get_pump_history, " +
        "get_medicine_history, get_temperature_history, get_activity_history). " +
        "This cannot be undone, so confirm the record with a history query " +
        "before deleting it.",
      inputSchema: z.object({
        child_uid: z.string(),
        type: z
          .enum(RECORD_TYPES)
          .describe(
            "Which tracker the record belongs to. Bottle, breastfeeding and " +
              "solids records are all 'feed'; potty records are 'diaper'.",
          ),
        interval_id: z
          .string()
          .describe("The interval_id from the corresponding history tool"),
      }),
    },
    async ({ child_uid, type, interval_id }) => {
      await hb.validateChild(child_uid);

      const tracker = type as TrackerType;
      await hb.deleteRecord(tracker, child_uid, interval_id);

      return ok({
        success: true,
        message: `Deleted ${type} record ${interval_id} for child ${child_uid}`,
        type,
        interval_id,
        collection: `${TRACKERS[tracker].collection}/${child_uid}/${TRACKERS[tracker].sub}`,
      });
    },
  );

  server.registerTool(
    "update_record",
    {
      description:
        "Edit fields on one existing record, identified by type + interval_id " +
        "from a history tool. `updates` is an object; allowed fields depend on " +
        "the record: start_time (ISO) and notes (string, or null to clear) " +
        "everywhere; sleep: end_time or duration_minutes; breastfeeding: " +
        "left/right_duration_minutes, last_side; bottle: amount, units, " +
        "bottle_type; diaper/potty: mode, pee_amount, poo_amount, color, " +
        "consistency, diaper_rash, how_it_happened; growth: weight, height, " +
        "head, units (imperial/metric); pump: total_amount or " +
        "left/right_amount, units, duration_minutes; medicine: amount, units; " +
        "temperature: amount, units; activity: mode, duration_minutes. " +
        "Unknown fields are refused. Confirm the record with a history query first.",
      inputSchema: z.object({
        child_uid: z.string(),
        type: z.enum(RECORD_TYPES),
        interval_id: z.string(),
        updates: z.record(z.string(), z.unknown()),
      }),
    },
    async ({ child_uid, type, interval_id, updates }) => {
      await hb.validateChild(child_uid);

      const keys = Object.keys(updates);
      if (!keys.length) fail("updates must contain at least one field");

      const record = await hb.getRecord(type, child_uid, interval_id);
      if (!record) fail(`Record ${interval_id} not found for type ${type}`);

      if (
        (type === "growth" && record.mode !== "growth") ||
        (type === "medicine" && record.mode !== "medication") ||
        (type === "temperature" && record.mode !== "temperature")
      ) {
        fail(`Record ${interval_id} is a ${record.mode} record, not ${type}`);
      }

      const fields: FieldUpdate[] = [];
      const applied: string[] = [];
      const set = (segments: string[], value: unknown, label: string) => {
        fields.push({ segments, value });
        applied.push(label);
      };

      const allowed = new Set<string>(["start_time", "notes"]);
      const mode = record.mode as string | undefined;

      if (type === "sleep") {
        allowed.add("end_time").add("duration_minutes");
      } else if (type === "feed" && mode === "breast") {
        allowed
          .add("left_duration_minutes")
          .add("right_duration_minutes")
          .add("last_side");
      } else if (type === "feed" && mode === "bottle") {
        allowed.add("amount").add("units").add("bottle_type");
      } else if (type === "feed" && mode === "solids") {
        // Foods/reactions are structured maps; only time/notes are safe here.
      } else if (type === "diaper") {
        for (const k of [
          "mode",
          "pee_amount",
          "poo_amount",
          "color",
          "consistency",
          "diaper_rash",
          "how_it_happened",
        ])
          allowed.add(k);
      } else if (type === "growth") {
        for (const k of ["weight", "height", "head", "units"]) allowed.add(k);
      } else if (type === "pump") {
        for (const k of [
          "total_amount",
          "left_amount",
          "right_amount",
          "units",
          "duration_minutes",
        ])
          allowed.add(k);
      } else if (type === "medicine") {
        allowed.add("amount").add("units");
      } else if (type === "temperature") {
        allowed.add("amount").add("units");
      } else if (type === "activity") {
        allowed.add("mode").add("duration_minutes");
      }

      for (const key of keys) {
        if (!allowed.has(key)) {
          fail(
            `Field '${key}' cannot be edited on a ${type}${mode ? ` (${mode})` : ""} record. ` +
              `Allowed: ${[...allowed].sort().join(", ")}`,
          );
        }
      }

      let startTs = Number(record.start);
      if ("start_time" in updates) {
        if (typeof updates.start_time !== "string") {
          fail("start_time must be an ISO datetime string");
        }
        startTs = isoToTimestamp(updates.start_time, hb.tz);
        set(["start"], dbl(startTs), "start_time");
      }

      if ("notes" in updates) {
        const notes = updates.notes;
        if (notes !== null && typeof notes !== "string") {
          fail("notes must be a string or null");
        }
        if (type === "sleep") {
          set(["details", "notes"], notes === null ? DELETE_FIELD : notes, "notes");
        } else if (type === "medicine") {
          set(["notes"], notes ?? "", "notes");
        } else {
          set(["notes"], notes === null ? DELETE_FIELD : notes, "notes");
        }
      }

      if (type === "sleep") {
        if ("end_time" in updates && "duration_minutes" in updates) {
          fail("Provide either end_time or duration_minutes, not both");
        }
        if ("end_time" in updates) {
          if (typeof updates.end_time !== "string") {
            fail("end_time must be an ISO datetime string");
          }
          const endTs = isoToTimestamp(updates.end_time, hb.tz);
          const duration = endTs - startTs;
          if (duration <= 0) fail("end_time must be after start_time");
          set(["duration"], dbl(duration), "end_time");
          set(["end_offset"], hb.offset(), "end_offset");
        }
        if ("duration_minutes" in updates) {
          set(
            ["duration"],
            dbl(asNonNegative(updates.duration_minutes, "duration_minutes") * 60),
            "duration_minutes",
          );
        }
      }

      if (type === "feed" && mode === "breast") {
        if ("left_duration_minutes" in updates) {
          set(
            ["leftDuration"],
            dbl(asNonNegative(updates.left_duration_minutes, "left_duration_minutes") * 60),
            "left_duration_minutes",
          );
        }
        if ("right_duration_minutes" in updates) {
          set(
            ["rightDuration"],
            dbl(asNonNegative(updates.right_duration_minutes, "right_duration_minutes") * 60),
            "right_duration_minutes",
          );
        }
        if ("last_side" in updates) {
          set(["lastSide"], asEnum(updates.last_side, "last_side", ["left", "right"]), "last_side");
        }
      }

      if (type === "feed" && mode === "bottle") {
        if ("amount" in updates) {
          const amount = asNumber(updates.amount, "amount");
          if (amount <= 0) fail("amount must be positive");
          set(["amount"], dbl(amount), "amount");
        }
        if ("units" in updates) {
          set(["units"], asEnum(updates.units, "units", ["oz", "ml"]), "units");
        }
        if ("bottle_type" in updates) {
          set(["bottleType"], asEnum(updates.bottle_type, "bottle_type", BOTTLE_TYPES), "bottle_type");
        }
      }

      if (type === "diaper") {
        if ("mode" in updates) {
          set(["mode"], asEnum(updates.mode, "mode", ["pee", "poo", "both", "dry"]), "mode");
        }
        for (const [key, seg] of [
          ["pee_amount", "pee"],
          ["poo_amount", "poo"],
        ] as const) {
          if (key in updates) {
            const value = updates[key];
            if (value === null) {
              set(["quantity", seg], DELETE_FIELD, key);
            } else {
              const label = asEnum(value, key, ["little", "medium", "big"]);
              set(["quantity", seg], dbl(AMOUNT_SCALE[label]), key);
            }
          }
        }
        if ("color" in updates) {
          set(
            ["color"],
            updates.color === null
              ? DELETE_FIELD
              : asEnum(updates.color, "color", ["yellow", "brown", "black", "green", "red", "gray"]),
            "color",
          );
        }
        if ("consistency" in updates) {
          set(
            ["consistency"],
            updates.consistency === null
              ? DELETE_FIELD
              : asEnum(updates.consistency, "consistency", [
                  "solid", "loose", "runny", "mucousy", "hard", "pebbles", "diarrhea",
                ]),
            "consistency",
          );
        }
        if ("diaper_rash" in updates) {
          if (typeof updates.diaper_rash !== "boolean") {
            fail("diaper_rash must be a boolean");
          }
          set(["diaperRash"], updates.diaper_rash ? true : DELETE_FIELD, "diaper_rash");
        }
        if ("how_it_happened" in updates) {
          if (!record.isPotty) fail("how_it_happened only applies to potty records");
          set(
            ["howItHappened"],
            asEnum(updates.how_it_happened, "how_it_happened", ["satButDry", "wentPotty", "accident"]),
            "how_it_happened",
          );
        }
      }

      if (type === "growth") {
        const unitSystem =
          "units" in updates
            ? asEnum(updates.units, "units", ["imperial", "metric"])
            : undefined;
        const tokens =
          unitSystem === "metric"
            ? { weight: "kg", height: "cm", head: "hcm" }
            : { weight: "lbs", height: "in", head: "hin" };
        let anyMeasurement = false;
        for (const key of ["weight", "height", "head"] as const) {
          if (key in updates) {
            anyMeasurement = true;
            const value = updates[key];
            if (value === null) {
              set([key], DELETE_FIELD, key);
              set([`${key}Units`], DELETE_FIELD, `${key}Units`);
            } else {
              const n = asNumber(value, key);
              if (n <= 0) fail(`${key} must be positive`);
              set([key], dbl(n), key);
              if (unitSystem) set([`${key}Units`], tokens[key], `${key}Units`);
            }
          }
        }
        if (unitSystem && !anyMeasurement) {
          fail("units only applies together with weight, height or head");
        }
      }

      if (type === "pump") {
        const hasTotal = "total_amount" in updates;
        const hasLeft = "left_amount" in updates;
        const hasRight = "right_amount" in updates;
        if (hasTotal && (hasLeft || hasRight)) {
          fail("Provide either total_amount or left/right amounts, not both");
        }
        if (hasTotal) {
          const total = asNonNegative(updates.total_amount, "total_amount");
          set(["entryMode"], "total", "entryMode");
          set(["leftAmount"], dbl(total / 2), "left_amount");
          set(["rightAmount"], dbl(total / 2), "right_amount");
        }
        if (hasLeft || hasRight) {
          set(["entryMode"], "leftright", "entryMode");
          if (hasLeft) {
            set(["leftAmount"], dbl(asNonNegative(updates.left_amount, "left_amount")), "left_amount");
          }
          if (hasRight) {
            set(["rightAmount"], dbl(asNonNegative(updates.right_amount, "right_amount")), "right_amount");
          }
        }
        if ("units" in updates) {
          set(["units"], asEnum(updates.units, "units", ["ml", "oz"]), "units");
        }
        if ("duration_minutes" in updates) {
          const value = updates.duration_minutes;
          if (value === null) {
            set(["duration"], DELETE_FIELD, "duration_minutes");
            set(["end_offset"], DELETE_FIELD, "end_offset");
          } else {
            set(["duration"], dbl(asNonNegative(value, "duration_minutes") * 60), "duration_minutes");
            set(["end_offset"], hb.offset(), "end_offset");
          }
        }
      }

      if (type === "medicine") {
        if ("amount" in updates) {
          const value = updates.amount;
          set(["amount"], dbl(value === null ? 0 : asNonNegative(value, "amount")), "amount");
        }
        if ("units" in updates) {
          set(
            ["units"],
            updates.units === null
              ? DELETE_FIELD
              : asEnum(updates.units, "units", ["ml", "oz", "tsp", "drops"]),
            "units",
          );
        }
      }

      if (type === "temperature") {
        if ("amount" in updates) {
          const amount = asNumber(updates.amount, "amount");
          if (amount <= 0) fail("amount must be positive");
          set(["amount"], dbl(amount), "amount");
        }
        if ("units" in updates) {
          set(["units"], asEnum(updates.units, "units", ["C", "F"]), "units");
        }
      }

      if (type === "activity") {
        if ("mode" in updates) {
          set(["mode"], asEnum(updates.mode, "mode", ACTIVITY_MODES), "mode");
        }
        if ("duration_minutes" in updates) {
          const value = updates.duration_minutes;
          if (value === null) {
            set(["duration"], DELETE_FIELD, "duration_minutes");
            set(["end_offset"], DELETE_FIELD, "end_offset");
          } else {
            set(["duration"], dbl(asNonNegative(value, "duration_minutes") * 60), "duration_minutes");
            set(["end_offset"], hb.offset(), "end_offset");
          }
        }
      }

      set(["lastUpdated"], dbl(hb.nowSec()), "lastUpdated");

      await hb.updateRecordFields(type, child_uid, interval_id, fields);

      const after = await hb.getRecord(type, child_uid, interval_id);

      return ok({
        success: true,
        message: `Updated ${type} record ${interval_id} for child ${child_uid}`,
        type,
        interval_id,
        updated_fields: [...new Set(applied)],
        start_time: after?.start
          ? timestampToLocalIso(Number(after.start), hb.tz)
          : null,
      });
    },
  );
}
