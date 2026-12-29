import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { DELETE_FIELD, Huckleberry, dbl, emptySleepDetails } from "../huckleberry";
import { shortId } from "../firestore";
import { isoToTimestamp, timestampToLocalIso } from "../tz";
import { ok } from "./util";

export function registerSleepTools(server: McpServer, hb: Huckleberry) {
  server.registerTool(
    "log_sleep",
    {
      description:
        "Directly log a completed sleep session without using the timer. " +
        "Useful for retroactive logging or importing sleep data. " +
        "Provide either end_time or duration_minutes, not both.",
      inputSchema: z.object({
        child_uid: z.string(),
        start_time: z
          .string()
          .describe(
            'Sleep start in ISO format, e.g. "2026-08-17T15:47:00". Naive values are read in the configured timezone.',
          ),
        end_time: z.string().optional(),
        duration_minutes: z.number().int().optional(),
        notes: z.string().optional().describe("Free-text note for this sleep"),
      }),
    },
    async ({ child_uid, start_time, end_time, duration_minutes, notes }) => {
      await hb.validateChild(child_uid);

      if (end_time == null && duration_minutes == null) {
        throw new Error("Either end_time or duration_minutes must be provided");
      }
      if (end_time != null && duration_minutes != null) {
        throw new Error(
          "Provide either end_time or duration_minutes, not both",
        );
      }

      const startTs = isoToTimestamp(start_time, hb.tz);

      let durationSec: number;
      let endTs: number;

      if (duration_minutes != null) {
        durationSec = duration_minutes * 60;
        endTs = startTs + durationSec;
      } else {
        endTs = isoToTimestamp(end_time!, hb.tz);
        durationSec = endTs - startTs;
        if (durationSec <= 0) {
          throw new Error("end_time must be after start_time");
        }
      }

      const id = shortId();
      const now = hb.nowSec();

      await hb.db.setDoc(`sleep/${child_uid}/intervals/${id}`, {
        _id: id,
        start: startTs,
        duration: durationSec,
        offset: hb.offset(),
        end_offset: hb.offset(),
        details: emptySleepDetails(notes),
        lastUpdated: dbl(now),
      });

      await hb.db.updateDoc(`sleep/${child_uid}`, {
        "prefs.lastSleep": {
          start: startTs,
          duration: durationSec,
          offset: hb.offset(),
        },
        "prefs.timestamp": { seconds: dbl(now) },
        "prefs.local_timestamp": dbl(now),
      });

      return ok({
        success: true,
        message: `Sleep logged for child ${child_uid}`,
        start_time: timestampToLocalIso(startTs, hb.tz),
        end_time: timestampToLocalIso(endTs, hb.tz),
        duration_minutes: Math.floor(durationSec / 60),
        notes: notes ?? null,
        interval_id: id,
      });
    },
  );

  server.registerTool(
    "start_sleep",
    {
      description:
        "Begin a sleep tracking session (starts the timer for this child). " +
        "Optional start_time backdates the start. If a timer is already " +
        "active, start_time moves its start (preserving its details) and " +
        "without start_time the running timer is left untouched. An " +
        "optional note is stored on the timer and carried into the saved " +
        "record on complete.",
      inputSchema: z.object({
        child_uid: z.string(),
        start_time: z
          .string()
          .optional()
          .describe(
            'Sleep start in ISO format, e.g. "2026-08-17T19:33:00". Naive values are read in the configured timezone; defaults to now.',
          ),
        notes: z.string().optional().describe("Free-text note for this sleep"),
      }),
    },
    async ({ child_uid, start_time, notes }) => {
      await hb.validateChild(child_uid);

      const now = hb.nowSec();
      const requestedStartMs =
        start_time != null ? isoToTimestamp(start_time, hb.tz) * 1000 : undefined;
      const timer = await hb.getTimer("sleep", child_uid);

      if (timer?.active) {
        const currentStartMs =
          timer.timerStartTime != null
            ? Number(timer.timerStartTime)
            : timer.timestamp?.seconds != null
              ? Number(timer.timestamp.seconds) * 1000
              : undefined;

        if (requestedStartMs == null) {
          // Leave the running timer alone; only a note may be merged in.
          if (notes != null) {
            await hb.db.updateDoc(`sleep/${child_uid}`, {
              "timer.details": {
                ...(timer.details ?? emptySleepDetails()),
                notes,
              },
              "timer.timestamp": { seconds: dbl(now) },
              "timer.local_timestamp": dbl(now),
            });
          }
          return ok({
            success: false,
            message:
              "Sleep timer is already active; ignoring start request" +
              (notes != null ? " (note updated)" : ""),
            start_time:
              currentStartMs != null
                ? timestampToLocalIso(currentStartMs / 1000, hb.tz)
                : null,
            timestamp: timestampToLocalIso(now, hb.tz),
          });
        }

        if (
          timer.paused &&
          timer.timerEndTime != null &&
          requestedStartMs > Number(timer.timerEndTime)
        ) {
          throw new Error(
            "start_time must not be after the paused sleep end time",
          );
        }

        const updates: Record<string, unknown> = {
          "timer.timerStartTime": dbl(requestedStartMs),
          "timer.timestamp": { seconds: dbl(now) },
          "timer.local_timestamp": dbl(now),
        };
        if (notes != null) {
          updates["timer.details"] = {
            ...(timer.details ?? emptySleepDetails()),
            notes,
          };
        }
        await hb.db.updateDoc(`sleep/${child_uid}`, updates);

        return ok({
          success: true,
          message: `Sleep timer start moved for child ${child_uid}`,
          start_time: timestampToLocalIso(requestedStartMs / 1000, hb.tz),
          timestamp: timestampToLocalIso(now, hb.tz),
        });
      }

      const startMs = requestedStartMs ?? now * 1000;

      await hb.db.mergeDoc(`sleep/${child_uid}`, {
        timer: {
          active: true,
          paused: false,
          timestamp: { seconds: dbl(now) },
          local_timestamp: dbl(now),
          timerStartTime: dbl(startMs),
          uuid: shortId(),
          details: emptySleepDetails(notes),
        },
      });

      return ok({
        success: true,
        message: `Sleep tracking started for child ${child_uid}`,
        start_time: timestampToLocalIso(startMs / 1000, hb.tz),
        timestamp: timestampToLocalIso(now, hb.tz),
      });
    },
  );

  server.registerTool(
    "pause_sleep",
    {
      description: "Pause an active, running sleep tracking session.",
      inputSchema: z.object({ child_uid: z.string() }),
    },
    async ({ child_uid }) => {
      await hb.validateChild(child_uid);

      const timer = await hb.getTimer("sleep", child_uid);
      if (!timer?.active) {
        return ok({
          success: false,
          message: "Sleep is not active; ignoring pause request",
        });
      }
      if (timer.paused) {
        return ok({ success: false, message: "Sleep is already paused" });
      }

      const now = hb.nowSec();

      await hb.db.updateDoc(`sleep/${child_uid}`, {
        "timer.paused": true,
        "timer.active": true,
        "timer.timerEndTime": dbl(now * 1000),
        "timer.timestamp": { seconds: dbl(now) },
        "timer.local_timestamp": dbl(now),
      });

      return ok({
        success: true,
        message: `Sleep tracking paused for child ${child_uid}`,
        timestamp: timestampToLocalIso(now, hb.tz),
      });
    },
  );

  server.registerTool(
    "resume_sleep",
    {
      description: "Resume a paused sleep tracking session.",
      inputSchema: z.object({ child_uid: z.string() }),
    },
    async ({ child_uid }) => {
      await hb.validateChild(child_uid);

      const timer = await hb.getTimer("sleep", child_uid);
      if (!timer?.active) {
        return ok({
          success: false,
          message: "Sleep is not active; ignoring resume request",
        });
      }
      if (!timer.paused) {
        return ok({ success: false, message: "Sleep is not paused" });
      }

      const now = hb.nowSec();

      await hb.db.updateDoc(`sleep/${child_uid}`, {
        "timer.paused": false,
        "timer.active": true,
        "timer.timestamp": { seconds: dbl(now) },
        "timer.local_timestamp": dbl(now),
      });

      return ok({
        success: true,
        message: `Sleep tracking resumed for child ${child_uid}`,
        timestamp: timestampToLocalIso(now, hb.tz),
      });
    },
  );

  server.registerTool(
    "complete_sleep",
    {
      description:
        "Complete the active sleep session and save it to the child's history. " +
        "An optional note is merged into the timer's details, preserving any conditions or locations already set.",
      inputSchema: z.object({
        child_uid: z.string(),
        notes: z.string().optional().describe("Free-text note for this sleep"),
      }),
    },
    async ({ child_uid, notes }) => {
      await hb.validateChild(child_uid);

      const timer = await hb.getTimer("sleep", child_uid);
      if (!timer?.active) {
        return ok({
          success: false,
          message: "Sleep already completed; ignoring duplicate request",
        });
      }

      let timerStartMs: number | undefined = timer.timerStartTime;
      if (!timerStartMs) {
        const seconds = timer.timestamp?.seconds;
        if (seconds) {
          timerStartMs = Number(seconds) * 1000;
        } else {
          await hb.db.updateDoc(`sleep/${child_uid}`, {
            timer: DELETE_FIELD,
          });
          throw new Error(
            "Missing timerStartTime; cannot compute sleep duration",
          );
        }
      }

      const now = hb.nowSec();
      const endMs =
        timer.paused && timer.timerEndTime != null
          ? Number(timer.timerEndTime)
          : now * 1000;

      const durationSec = Math.trunc((endMs - Number(timerStartMs)) / 1000);
      const startSec = Math.trunc(Number(timerStartMs) / 1000);

      const id = shortId();

      await hb.db.setDoc(`sleep/${child_uid}/intervals/${id}`, {
        _id: id,
        start: startSec,
        duration: durationSec,
        offset: hb.offset(),
        end_offset: hb.offset(),
        // Merge, never replace: a note given at completion must not clobber
        // conditions/locations (or an earlier note) already on the timer.
        details:
          notes != null
            ? { ...(timer.details ?? emptySleepDetails()), notes }
            : (timer.details ?? emptySleepDetails()),
        lastUpdated: dbl(now),
      });

      await hb.db.updateDoc(`sleep/${child_uid}`, {
        timer: {
          active: false,
          paused: false,
          timestamp: { seconds: dbl(now) },
          timerStartTime: null,
          uuid: timer.uuid ?? shortId(),
          local_timestamp: dbl(now),
        },
        "prefs.lastSleep": {
          start: startSec,
          duration: durationSec,
          offset: hb.offset(),
        },
        "prefs.timestamp": { seconds: dbl(now) },
        "prefs.local_timestamp": dbl(now),
      });

      return ok({
        success: true,
        message: `Sleep tracking completed and saved for child ${child_uid}`,
        start_time: timestampToLocalIso(startSec, hb.tz),
        duration_minutes: Math.floor(durationSec / 60),
        notes:
          notes ??
          (typeof timer.details?.notes === "string"
            ? timer.details.notes
            : null),
        interval_id: id,
        timestamp: timestampToLocalIso(now, hb.tz),
      });
    },
  );

  server.registerTool(
    "cancel_sleep",
    {
      description:
        "Cancel the active sleep session and discard it (nothing is saved to history).",
      inputSchema: z.object({ child_uid: z.string() }),
    },
    async ({ child_uid }) => {
      await hb.validateChild(child_uid);

      const timer = await hb.getTimer("sleep", child_uid);
      const now = hb.nowSec();

      await hb.db.updateDoc(`sleep/${child_uid}`, {
        timer: {
          active: false,
          paused: false,
          timestamp: { seconds: dbl(now) },
          timerStartTime: null,
          uuid: timer?.uuid ?? shortId(),
          local_timestamp: dbl(now),
        },
      });

      return ok({
        success: true,
        message: `Sleep tracking cancelled for child ${child_uid}`,
        timestamp: timestampToLocalIso(now, hb.tz),
      });
    },
  );

  server.registerTool(
    "get_sleep_history",
    {
      description:
        "Get sleep history for a child. Dates are YYYY-MM-DD and inclusive on both ends; " +
        "start_date defaults to 7 days ago and end_date to now.",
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
        "sleep",
        child_uid,
        "intervals",
        start,
        end,
      );

      // Detail checkboxes are maps of flag -> bool; surface only the flags
      // that are set, as readable name lists.
      const setFlags = (flags: unknown): string[] =>
        flags != null && typeof flags === "object"
          ? Object.entries(flags as Record<string, unknown>)
              .filter(([, v]) => v === true)
              .map(([k]) => k)
          : [];

      const result = intervals.map((i) => {
        const startTs = i.start as number;
        const duration = (i.duration as number) ?? 0;
        const details = (i.details ?? {}) as Record<string, unknown>;

        return {
          interval_id: i.__id,
          start_time: timestampToLocalIso(startTs, hb.tz),
          // The Python server looked for an `end` field the backend never
          // writes, so end_time was always null. It is derived here.
          end_time: duration
            ? timestampToLocalIso(startTs + duration, hb.tz)
            : null,
          duration_minutes: Math.floor(duration / 60),
          notes:
            typeof details.notes === "string" ? details.notes : null,
          start_sleep_condition: setFlags(details.startSleepCondition),
          sleep_locations: setFlags(details.sleepLocations),
          end_sleep_condition: setFlags(details.endSleepCondition),
        };
      });

      return ok(result);
    },
  );
}
