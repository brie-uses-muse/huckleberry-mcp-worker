import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { Huckleberry, dbl } from "../huckleberry";
import { intervalId } from "../firestore";
import { isoToTimestamp, timestampToLocalIso } from "../tz";
import { ok } from "./util";

/**
 * Medicine and temperature share the health tracker with growth:
 * health/{childUid}/data rows told apart by `mode` ("medication" /
 * "temperature" / "growth"), selectable medicine types under
 * health/{childUid}/types, and prefs.lastMedication / prefs.lastTemperature
 * summaries on the parent document.
 */

export function registerHealthTools(server: McpServer, hb: Huckleberry) {
  server.registerTool(
    "list_medicine_types",
    {
      description:
        "List the child's active medicine types. Pass a type's id to " +
        "log_medicine.",
      inputSchema: z.object({ child_uid: z.string() }),
    },
    async ({ child_uid }) => {
      await hb.validateChild(child_uid);

      const docs = await hb.db.runQuery(`health/${child_uid}`, "types", []);

      const types = docs
        .filter((d) => d.active)
        .sort((a, b) =>
          String(a.name ?? "").localeCompare(String(b.name ?? ""), undefined, {
            sensitivity: "base",
          }),
        )
        .map((d) => {
          const lastTake = d.lastTake as Record<string, any> | undefined;
          return {
            id: (d._id as string) ?? d.__id,
            name: d.name as string,
            last_take: lastTake
              ? {
                  amount: lastTake.amount ?? null,
                  units: lastTake.units ?? null,
                }
              : null,
          };
        });

      return ok(types);
    },
  );

  server.registerTool(
    "create_medicine_type",
    {
      description:
        "Create a selectable medicine type for the child, e.g. \"Vitamin D\" " +
        "or \"Tylenol\". Returns the new type, ready for log_medicine.",
      inputSchema: z.object({
        child_uid: z.string(),
        name: z.string(),
      }),
    },
    async ({ child_uid, name }) => {
      await hb.validateChild(child_uid);

      const medicineName = name.trim();
      if (!medicineName) throw new Error("Medicine name must be non-empty");

      const id = intervalId(Date.now());

      await hb.db.setDoc(`health/${child_uid}/types/${id}`, {
        _id: id,
        active: true,
        mode: "medication",
        name: medicineName,
      });

      return ok({
        success: true,
        message: `Medicine type '${medicineName}' created for child ${child_uid}`,
        medicine_type: { id, name: medicineName },
      });
    },
  );

  server.registerTool(
    "log_medicine",
    {
      description:
        "Log a medicine dose. medicine_type_id comes from " +
        "list_medicine_types or create_medicine_type. Amount is optional; " +
        "when given, units are required. Supports retroactive logging via " +
        "the timestamp argument.",
      inputSchema: z.object({
        child_uid: z.string(),
        medicine_type_id: z.string(),
        amount: z.number().nonnegative().optional(),
        units: z.enum(["ml", "oz", "tsp", "drops"]).optional(),
        notes: z.string().optional(),
        timestamp: z
          .string()
          .optional()
          .describe("ISO datetime; defaults to now"),
      }),
    },
    async ({ child_uid, medicine_type_id, amount, units, notes, timestamp }) => {
      await hb.validateChild(child_uid);

      if (amount != null && units == null) {
        throw new Error("Medicine units are required when an amount is provided");
      }

      const typeDoc = await hb.db.getDoc(
        `health/${child_uid}/types/${medicine_type_id}`,
      );
      if (!typeDoc || typeof typeDoc.name !== "string") {
        throw new Error(
          `Medicine type '${medicine_type_id}' not found. ` +
            "Use list_medicine_types, or create_medicine_type first.",
        );
      }
      const medicineName = typeDoc.name;

      const now = hb.nowSec();
      const startTs = timestamp ? isoToTimestamp(timestamp, hb.tz) : now;
      const id = intervalId(now * 1000);

      // A blank amount is stored as 0.0, and notes as an empty string.
      const entry: Record<string, unknown> = {
        mode: "medication",
        start: dbl(startTs),
        lastUpdated: dbl(now),
        offset: hb.offset(),
        medication_id: medicine_type_id,
        medication_name: medicineName,
        amount: dbl(amount ?? 0),
        notes: notes ?? "",
        tz: hb.tz,
      };
      if (units) entry.units = units;

      const healthDoc = await hb.db.getDoc(`health/${child_uid}`);
      const prefs = (healthDoc?.prefs as Record<string, any>) ?? {};
      const existingLast = prefs.lastMedication as
        | Record<string, any>
        | undefined;

      await hb.db.setDoc(`health/${child_uid}/data/${id}`, entry);

      const lastTake: Record<string, unknown> = { reminderType: "at" };
      if (amount != null) lastTake.amount = dbl(amount);
      if (units) lastTake.units = units;

      await hb.db.mergeDoc(`health/${child_uid}/types/${medicine_type_id}`, {
        lastTake,
      });

      if (
        existingLast?.start == null ||
        startTs >= Number(existingLast.start)
      ) {
        const summary: Record<string, unknown> = {
          ...entry,
          _id: id,
          type: "health",
          isNight: false,
          multientry_key: null,
        };
        // The summary keeps the most recent units even when this dose was
        // logged without any.
        const latestUnits = units ?? existingLast?.units;
        if (latestUnits) summary.units = latestUnits;
        else delete summary.units;

        await hb.db.updateDoc(`health/${child_uid}`, {
          "prefs.lastMedication": summary,
          "prefs.timestamp": { seconds: dbl(now) },
          "prefs.local_timestamp": dbl(now),
        });
      }

      return ok({
        success: true,
        message:
          `Medicine logged for child ${child_uid}: ${medicineName}` +
          (amount != null ? ` ${amount}${units}` : ""),
        medicine_name: medicineName,
        medicine_type_id,
        amount: amount ?? null,
        units: units ?? null,
        timestamp: timestampToLocalIso(startTs, hb.tz),
        interval_id: id,
      });
    },
  );

  server.registerTool(
    "get_medicine_history",
    {
      description:
        "Get medicine dose history for a child. Dates are YYYY-MM-DD and " +
        "inclusive on both ends; start_date defaults to 7 days ago and " +
        "end_date to now.",
      inputSchema: z.object({
        child_uid: z.string(),
        start_date: z.string().optional(),
        end_date: z.string().optional(),
      }),
    },
    async ({ child_uid, start_date, end_date }) => {
      await hb.validateChild(child_uid);

      const { start, end } = hb.resolveRange(start_date, end_date, 7);
      const entries = await hb.getIntervals(
        "health",
        child_uid,
        "data",
        start,
        end,
      );

      const result = entries
        .filter((e) => e.mode === "medication")
        .map((e) => ({
          interval_id: e.__id,
          timestamp: timestampToLocalIso(e.start as number, hb.tz),
          medicine_name: (e.medication_name as string) ?? null,
          medicine_type_id: (e.medication_id as string) ?? null,
          amount: (e.amount as number) ?? null,
          units: (e.units as string) ?? null,
          notes: (e.notes as string) || null,
          is_multi_entry: e.__multi,
        }));

      return ok(result);
    },
  );

  server.registerTool(
    "log_temperature",
    {
      description:
        "Log a body-temperature measurement. Supports retroactive logging " +
        "via the timestamp argument.",
      inputSchema: z.object({
        child_uid: z.string(),
        amount: z.number().positive(),
        units: z.enum(["C", "F"]).default("F"),
        notes: z.string().optional(),
        timestamp: z
          .string()
          .optional()
          .describe("ISO datetime; defaults to now"),
      }),
    },
    async ({ child_uid, amount, units, notes, timestamp }) => {
      await hb.validateChild(child_uid);

      const now = hb.nowSec();
      const startTs = timestamp ? isoToTimestamp(timestamp, hb.tz) : now;
      const id = intervalId(now * 1000);

      const entry: Record<string, unknown> = {
        mode: "temperature",
        start: dbl(startTs),
        lastUpdated: dbl(now),
        offset: hb.offset(),
        amount: dbl(amount),
        units,
        tz: hb.tz,
      };
      if (notes) entry.notes = notes;

      const healthDoc = await hb.db.getDoc(`health/${child_uid}`);
      const prefs = (healthDoc?.prefs as Record<string, any>) ?? {};
      const existingStart = prefs.lastTemperature?.start;

      await hb.db.setDoc(`health/${child_uid}/data/${id}`, entry);

      if (existingStart == null || startTs >= Number(existingStart)) {
        // The summary carries no notes, even when the row does.
        await hb.db.updateDoc(`health/${child_uid}`, {
          "prefs.lastTemperature": {
            _id: id,
            type: "health",
            mode: "temperature",
            start: dbl(startTs),
            lastUpdated: dbl(now),
            offset: hb.offset(),
            amount: dbl(amount),
            units,
            multientry_key: null,
          },
          "prefs.timestamp": { seconds: dbl(now) },
          "prefs.local_timestamp": dbl(now),
        });
      }

      return ok({
        success: true,
        message: `Temperature logged for child ${child_uid}: ${amount}°${units}`,
        amount,
        units,
        timestamp: timestampToLocalIso(startTs, hb.tz),
        interval_id: id,
      });
    },
  );

  server.registerTool(
    "get_temperature_history",
    {
      description:
        "Get temperature history for a child. Dates are YYYY-MM-DD and " +
        "inclusive on both ends; start_date defaults to 7 days ago and " +
        "end_date to now.",
      inputSchema: z.object({
        child_uid: z.string(),
        start_date: z.string().optional(),
        end_date: z.string().optional(),
      }),
    },
    async ({ child_uid, start_date, end_date }) => {
      await hb.validateChild(child_uid);

      const { start, end } = hb.resolveRange(start_date, end_date, 7);
      const entries = await hb.getIntervals(
        "health",
        child_uid,
        "data",
        start,
        end,
      );

      const result = entries
        .filter((e) => e.mode === "temperature")
        .map((e) => ({
          interval_id: e.__id,
          timestamp: timestampToLocalIso(e.start as number, hb.tz),
          amount: (e.amount as number) ?? null,
          units: (e.units as string) ?? null,
          notes: (e.notes as string) || null,
          is_multi_entry: e.__multi,
        }));

      return ok(result);
    },
  );
}
