import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { DELETE_FIELD, Huckleberry, dbl } from "../huckleberry";
import { intervalId, shortId } from "../firestore";
import { isoToTimestamp, timestampToLocalIso } from "../tz";
import { ok } from "./util";

/**
 * Pumping lives in its own tracker: pump/{childUid} holds { timer, prefs },
 * sessions are pump/{childUid}/intervals rows. Timer startTime/endTime are
 * milliseconds, unlike the second-based interval fields. A "total" entry
 * stores half the total in each side field, so leftAmount + rightAmount
 * equals the entered total.
 */

const UNITS = z.enum(["ml", "oz"]);

interface PumpAmounts {
  entryMode: "total" | "leftright";
  left: number;
  right: number;
  total: number;
}

function resolveAmounts(
  totalAmount: number | undefined,
  leftAmount: number | undefined,
  rightAmount: number | undefined,
): PumpAmounts {
  if (totalAmount != null) {
    if (leftAmount != null || rightAmount != null) {
      throw new Error(
        "Provide either total_amount or left/right amounts, not both",
      );
    }
    if (!Number.isFinite(totalAmount) || totalAmount < 0) {
      throw new Error("total_amount must be a non-negative finite number");
    }
    return {
      entryMode: "total",
      left: totalAmount / 2,
      right: totalAmount / 2,
      total: totalAmount,
    };
  }

  if (leftAmount == null || rightAmount == null) {
    throw new Error(
      "Provide total_amount, or both left_amount and right_amount",
    );
  }
  for (const [label, value] of [
    ["left_amount", leftAmount],
    ["right_amount", rightAmount],
  ] as const) {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`${label} must be a non-negative finite number`);
    }
  }

  return {
    entryMode: "leftright",
    left: leftAmount,
    right: rightAmount,
    total: leftAmount + rightAmount,
  };
}

const AMOUNT_FIELDS = {
  total_amount: z.number().optional(),
  left_amount: z.number().optional(),
  right_amount: z.number().optional(),
  units: UNITS.optional(),
  notes: z.string().optional(),
};

export function registerPumpTools(server: McpServer, hb: Huckleberry) {
  /** Write one pump interval plus the prefs.lastPump summary. */
  async function logPumpInterval(
    childUid: string,
    startTs: number,
    durationSec: number | undefined,
    amounts: PumpAmounts,
    units: string,
    notes: string | undefined,
    updatePrefTimestamps: boolean,
  ): Promise<string> {
    const now = hb.nowSec();
    const id = intervalId(now * 1000);

    const interval: Record<string, unknown> = {
      start: dbl(startTs),
      entryMode: amounts.entryMode,
      leftAmount: dbl(amounts.left),
      rightAmount: dbl(amounts.right),
      units,
      offset: hb.offset(),
      lastUpdated: dbl(now),
      tz: hb.tz,
    };
    if (durationSec != null) {
      interval.duration = dbl(durationSec);
      interval.end_offset = hb.offset();
    }
    if (notes) interval.notes = notes;

    // Read the current summary before writing, so a retroactive log does
    // not repoint prefs.lastPump at an older session.
    const pumpDoc = await hb.db.getDoc(`pump/${childUid}`);
    const prefs = (pumpDoc?.prefs as Record<string, any>) ?? {};
    const existingStart = prefs.lastPump?.start;

    await hb.db.setDoc(`pump/${childUid}/intervals/${id}`, interval);

    if (existingStart == null || startTs >= Number(existingStart)) {
      const lastPump: Record<string, unknown> = {
        start: dbl(startTs),
        entryMode: amounts.entryMode,
        leftAmount: dbl(amounts.left),
        rightAmount: dbl(amounts.right),
        units,
        offset: hb.offset(),
      };
      if (durationSec != null) lastPump.duration = dbl(durationSec);

      const updates: Record<string, unknown> = {
        "prefs.lastPump": lastPump,
      };
      if (updatePrefTimestamps) {
        updates["prefs.timestamp"] = { seconds: dbl(now) };
        updates["prefs.local_timestamp"] = dbl(now);
      }
      await hb.db.updateDoc(`pump/${childUid}`, updates);
    }

    return id;
  }

  /** The minimal inactive timer shape the app leaves after save/cancel. */
  function inactiveTimer(uuid: string, nowMs: number) {
    return {
      active: false,
      timestamp: { seconds: dbl(nowMs / 1000) },
      local_timestamp: dbl(nowMs / 1000),
      startTime: dbl(nowMs),
      uuid,
    };
  }

  server.registerTool(
    "log_pump",
    {
      description:
        "Log a completed pumping session. Provide total_amount, or both " +
        "left_amount and right_amount. Supports retroactive logging via " +
        "the timestamp argument.",
      inputSchema: z.object({
        child_uid: z.string(),
        ...AMOUNT_FIELDS,
        duration_minutes: z.number().nonnegative().optional(),
        timestamp: z
          .string()
          .optional()
          .describe("ISO datetime; defaults to now"),
      }),
    },
    async ({
      child_uid,
      total_amount,
      left_amount,
      right_amount,
      units,
      notes,
      duration_minutes,
      timestamp,
    }) => {
      await hb.validateChild(child_uid);

      const amounts = resolveAmounts(total_amount, left_amount, right_amount);
      const startTs = timestamp
        ? isoToTimestamp(timestamp, hb.tz)
        : hb.nowSec();
      const resolvedUnits = units ?? "ml";

      const id = await logPumpInterval(
        child_uid,
        startTs,
        duration_minutes != null ? duration_minutes * 60 : undefined,
        amounts,
        resolvedUnits,
        notes,
        true,
      );

      return ok({
        success: true,
        message: `Pumping logged for child ${child_uid}: ${amounts.total}${resolvedUnits}`,
        entry_mode: amounts.entryMode,
        total_amount: amounts.total,
        left_amount: amounts.left,
        right_amount: amounts.right,
        units: resolvedUnits,
        duration_minutes: duration_minutes ?? null,
        timestamp: timestampToLocalIso(startTs, hb.tz),
        interval_id: id,
      });
    },
  );

  server.registerTool(
    "start_pump",
    {
      description:
        "Begin a pumping timer. If one is already running, passing " +
        "start_time moves its start; without start_time it is left alone.",
      inputSchema: z.object({
        child_uid: z.string(),
        start_time: z
          .string()
          .optional()
          .describe("ISO datetime; defaults to now"),
      }),
    },
    async ({ child_uid, start_time }) => {
      await hb.validateChild(child_uid);

      const timer = await hb.getTimer("pump", child_uid);
      const nowMs = Date.now();
      const now = nowMs / 1000;
      const requestedStartMs = start_time
        ? isoToTimestamp(start_time, hb.tz) * 1000
        : undefined;

      if (timer?.active) {
        if (requestedStartMs == null) {
          return ok({
            success: false,
            message: "Pump timer is already active; ignoring start request",
            start_time:
              timer.startTime != null
                ? timestampToLocalIso(Number(timer.startTime) / 1000, hb.tz)
                : null,
            timestamp: timestampToLocalIso(now, hb.tz),
          });
        }
        if (
          timer.paused &&
          timer.endTime != null &&
          requestedStartMs > Number(timer.endTime)
        ) {
          throw new Error(
            "start_time must not be after the paused pump end time",
          );
        }

        await hb.db.updateDoc(`pump/${child_uid}`, {
          "timer.startTime": dbl(requestedStartMs),
          "timer.timestamp": { seconds: dbl(now) },
          "timer.local_timestamp": dbl(now),
        });

        return ok({
          success: true,
          message: `Pump timer start moved for child ${child_uid}`,
          start_time: timestampToLocalIso(requestedStartMs / 1000, hb.tz),
          timestamp: timestampToLocalIso(now, hb.tz),
        });
      }

      const startMs = requestedStartMs ?? nowMs;

      await hb.db.mergeDoc(`pump/${child_uid}`, {
        timer: {
          active: true,
          paused: false,
          timestamp: { seconds: dbl(now) },
          local_timestamp: dbl(now),
          startTime: dbl(startMs),
          uuid: (timer?.uuid as string) ?? shortId(),
        },
      });

      return ok({
        success: true,
        message: `Pumping started for child ${child_uid}`,
        start_time: timestampToLocalIso(startMs / 1000, hb.tz),
        timestamp: timestampToLocalIso(now, hb.tz),
      });
    },
  );

  server.registerTool(
    "pause_pump",
    {
      description: "Pause the active pumping timer.",
      inputSchema: z.object({ child_uid: z.string() }),
    },
    async ({ child_uid }) => {
      await hb.validateChild(child_uid);

      const timer = await hb.getTimer("pump", child_uid);
      if (!timer?.active) {
        return ok({
          success: false,
          message: "Pumping is not active; ignoring pause request",
        });
      }
      if (timer.paused) {
        return ok({ success: false, message: "Pumping is already paused" });
      }

      const nowMs = Date.now();
      const now = nowMs / 1000;

      await hb.db.updateDoc(`pump/${child_uid}`, {
        "timer.active": true,
        "timer.paused": true,
        "timer.endTime": dbl(nowMs),
        "timer.timestamp": { seconds: dbl(now) },
        "timer.local_timestamp": dbl(now),
      });

      return ok({
        success: true,
        message: `Pumping paused for child ${child_uid}`,
        timestamp: timestampToLocalIso(now, hb.tz),
      });
    },
  );

  server.registerTool(
    "resume_pump",
    {
      description: "Resume the paused pumping timer.",
      inputSchema: z.object({ child_uid: z.string() }),
    },
    async ({ child_uid }) => {
      await hb.validateChild(child_uid);

      const timer = await hb.getTimer("pump", child_uid);
      if (!timer?.active) {
        return ok({
          success: false,
          message: "Pumping is not active; ignoring resume request",
        });
      }
      if (!timer.paused) {
        return ok({ success: false, message: "Pumping is not paused" });
      }

      const now = hb.nowSec();

      await hb.db.updateDoc(`pump/${child_uid}`, {
        "timer.active": true,
        "timer.paused": false,
        "timer.endTime": DELETE_FIELD,
        "timer.timestamp": { seconds: dbl(now) },
        "timer.local_timestamp": dbl(now),
      });

      return ok({
        success: true,
        message: `Pumping resumed for child ${child_uid}`,
        timestamp: timestampToLocalIso(now, hb.tz),
      });
    },
  );

  server.registerTool(
    "complete_pump",
    {
      description:
        "Complete the active pumping timer and save it with its amounts. " +
        "Provide total_amount, or both left_amount and right_amount. " +
        "start_time/end_time optionally override the timer's times.",
      inputSchema: z.object({
        child_uid: z.string(),
        ...AMOUNT_FIELDS,
        start_time: z.string().optional(),
        end_time: z.string().optional(),
      }),
    },
    async ({
      child_uid,
      total_amount,
      left_amount,
      right_amount,
      units,
      notes,
      start_time,
      end_time,
    }) => {
      await hb.validateChild(child_uid);

      const amounts = resolveAmounts(total_amount, left_amount, right_amount);

      const timer = await hb.getTimer("pump", child_uid);
      if (!timer?.active) {
        return ok({
          success: false,
          message: "Pumping is not active; ignoring complete request",
        });
      }

      let startMs: number;
      if (start_time) {
        startMs = isoToTimestamp(start_time, hb.tz) * 1000;
      } else if (timer.startTime != null) {
        startMs = Number(timer.startTime);
      } else {
        throw new Error("Active pump timer is missing startTime");
      }

      const nowMs = Date.now();
      let endMs: number;
      if (end_time) {
        endMs = isoToTimestamp(end_time, hb.tz) * 1000;
      } else if (timer.paused && timer.endTime != null) {
        endMs = Number(timer.endTime);
      } else {
        endMs = nowMs;
      }

      const durationSec = (endMs - startMs) / 1000;
      if (durationSec < 0) {
        throw new Error("end_time must not precede start_time");
      }

      const resolvedUnits = units ?? (timer.units as string) ?? "ml";

      const id = await logPumpInterval(
        child_uid,
        startMs / 1000,
        durationSec,
        amounts,
        resolvedUnits,
        notes,
        false,
      );

      await hb.db.updateDoc(`pump/${child_uid}`, {
        timer: inactiveTimer((timer.uuid as string) ?? shortId(), nowMs),
      });

      return ok({
        success: true,
        message: `Pumping completed and saved for child ${child_uid}: ${amounts.total}${resolvedUnits}`,
        entry_mode: amounts.entryMode,
        total_amount: amounts.total,
        left_amount: amounts.left,
        right_amount: amounts.right,
        units: resolvedUnits,
        start_time: timestampToLocalIso(startMs / 1000, hb.tz),
        duration_minutes: durationSec / 60,
        interval_id: id,
        timestamp: timestampToLocalIso(nowMs / 1000, hb.tz),
      });
    },
  );

  server.registerTool(
    "cancel_pump",
    {
      description:
        "Cancel the active pumping timer and discard it (nothing is saved).",
      inputSchema: z.object({ child_uid: z.string() }),
    },
    async ({ child_uid }) => {
      await hb.validateChild(child_uid);

      const timer = await hb.getTimer("pump", child_uid);
      if (!timer?.active) {
        return ok({
          success: false,
          message: "Pumping is not active; ignoring cancel request",
        });
      }

      const nowMs = Date.now();

      await hb.db.updateDoc(`pump/${child_uid}`, {
        timer: inactiveTimer((timer.uuid as string) ?? shortId(), nowMs),
      });

      return ok({
        success: true,
        message: `Pumping cancelled for child ${child_uid}`,
        timestamp: timestampToLocalIso(nowMs / 1000, hb.tz),
      });
    },
  );

  server.registerTool(
    "get_pump_history",
    {
      description:
        "Get pumping history for a child. Dates are YYYY-MM-DD and " +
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
      const intervals = await hb.getIntervals(
        "pump",
        child_uid,
        "intervals",
        start,
        end,
      );

      const result = intervals.map((i) => {
        const left = Number(i.leftAmount ?? 0);
        const right = Number(i.rightAmount ?? 0);
        const duration = i.duration != null ? Number(i.duration) : null;

        return {
          interval_id: i.__id,
          start_time: timestampToLocalIso(i.start as number, hb.tz),
          entry_mode: (i.entryMode as string) ?? null,
          total_amount: left + right,
          left_amount: i.leftAmount ?? null,
          right_amount: i.rightAmount ?? null,
          units: i.units ?? null,
          duration_minutes: duration != null ? duration / 60 : null,
          notes: (i.notes as string) || null,
          is_multi_entry: i.__multi,
        };
      });

      return ok(result);
    },
  );
}
