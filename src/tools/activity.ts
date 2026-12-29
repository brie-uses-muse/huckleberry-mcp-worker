import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  ACTIVITY_LAST_FIELD,
  ACTIVITY_MODES,
  ActivityMode,
  Huckleberry,
  dbl,
} from "../huckleberry";
import { intervalId, shortId } from "../firestore";
import { isoToTimestamp, timestampToLocalIso } from "../tz";
import { ok } from "./util";

/**
 * Activities live in activities/{childUid}: intervals/{id} rows plus a timer
 * map keyed by mode, one entry per activity kind. Timer startTime/endTime
 * are milliseconds; interval start/duration are seconds. Ported from
 * Woyken/py-huckleberry-api _activity.py, including its timer semantics:
 * pausing banks duration, resuming counts paused wall-clock time (the app
 * derives duration from startTime), and switching reassigns the running
 * timer to another mode.
 */

const MODE = z.enum(ACTIVITY_MODES);

type TimerEntry = Record<string, any>;

function activityDurationSec(startMs: number, endMs: number): number {
  const elapsedMs = endMs - startMs;
  if (elapsedMs < 0) {
    throw new Error("Activity timer end time must not precede start time");
  }
  return Math.floor((elapsedMs + 500) / 1000);
}

export function registerActivityTools(server: McpServer, hb: Huckleberry) {

  // mergeDoc masks only top-level fields, so writing timer:{mode:{...}}
  // would replace the whole timer map. Address timer.<mode> directly.
  async function setTimerEntry(
    childUid: string,
    entries: Array<[ActivityMode, Record<string, unknown>]>,
  ): Promise<void> {
    await hb.db.updateDocSegments(
      `activities/${childUid}`,
      entries.map(([mode, value]) => ({
        segments: ["timer", mode],
        value: value as never,
      })),
    );
  }

  async function patchTimerFields(
    childUid: string,
    mode: ActivityMode,
    fields: Record<string, unknown>,
  ): Promise<void> {
    await hb.db.updateDocSegments(
      `activities/${childUid}`,
      Object.entries(fields).map(([k, value]) => ({
        segments: ["timer", mode, k],
        value: value as never,
      })),
    );
  }

  async function getDoc(childUid: string) {
    return (await hb.db.getDoc(`activities/${childUid}`)) ?? {};
  }

  function timerOf(doc: Record<string, any>, mode: ActivityMode): TimerEntry | null {
    return (doc.timer as Record<string, any> | undefined)?.[mode] ?? null;
  }

  function activeMode(doc: Record<string, any>): ActivityMode | null {
    for (const mode of ACTIVITY_MODES) {
      if (timerOf(doc, mode)?.active) return mode;
    }
    return null;
  }

  function sharedUuid(doc: Record<string, any>): string {
    for (const mode of ACTIVITY_MODES) {
      const t = timerOf(doc, mode);
      if (t?.uuid) return t.uuid as string;
    }
    return shortId();
  }

  /** Write one interval plus the per-mode prefs.last* summary when newest. */
  async function logInterval(
    childUid: string,
    mode: ActivityMode,
    startTs: number,
    durationSec: number | undefined,
    notes: string | undefined,
  ): Promise<string> {
    const now = hb.nowSec();
    const id = intervalId(now * 1000);

    const interval: Record<string, unknown> = {
      mode,
      start: dbl(startTs),
      offset: hb.offset(),
      lastUpdated: dbl(now),
      tz: hb.tz,
    };
    if (durationSec != null) {
      interval.duration = dbl(durationSec);
      interval.end_offset = hb.offset();
    }
    if (notes) interval.notes = notes;

    const doc = await getDoc(childUid);
    const field = ACTIVITY_LAST_FIELD[mode];
    const existingStart = (doc.prefs as Record<string, any>)?.[field]?.start;

    await hb.db.setDoc(`activities/${childUid}/intervals/${id}`, interval);

    if (existingStart == null || startTs >= Number(existingStart)) {
      const last: Record<string, unknown> = {
        start: dbl(startTs),
        offset: hb.offset(),
      };
      if (durationSec != null) {
        last.duration = dbl(durationSec);
        last.end_offset = hb.offset();
      }
      await hb.db.updateDoc(`activities/${childUid}`, {
        [`prefs.${field}`]: last,
        "prefs.timestamp": { seconds: dbl(now) },
        "prefs.local_timestamp": dbl(now),
      });
    }

    return id;
  }

  async function resetTimer(
    childUid: string,
    mode: ActivityMode,
    timer: TimerEntry,
    durationSec: number,
  ): Promise<void> {
    const nowMs = Date.now();
    const now = nowMs / 1000;
    const startMs = Number(timer.startTime ?? nowMs);
    await setTimerEntry(childUid, [
      [
        mode,
        {
          active: false,
          paused: false,
          timestamp: { seconds: dbl(now) },
          local_timestamp: dbl(now),
          startTime: dbl(nowMs),
          endTime: dbl(startMs + durationSec * 1000),
          duration: dbl(durationSec),
          notes: (timer.notes as string) ?? "",
          uuid: (timer.uuid as string) ?? shortId(),
        },
      ],
    ]);
  }

  server.registerTool(
    "log_activity",
    {
      description:
        "Log an activity directly (bath, tummyTime, storyTime, screenTime, " +
        "skinToSkin, outdoorPlay, indoorPlay, brushTeeth). Duration in minutes; " +
        "omit it for a point-in-time entry like brush teeth.",
      inputSchema: z.object({
        child_uid: z.string(),
        mode: MODE,
        start_time: z
          .string()
          .optional()
          .describe("ISO datetime; defaults to now"),
        duration_minutes: z.number().nonnegative().optional(),
        notes: z.string().optional(),
      }),
    },
    async ({ child_uid, mode, start_time, duration_minutes, notes }) => {
      await hb.validateChild(child_uid);
      const startTs = start_time
        ? isoToTimestamp(start_time, hb.tz)
        : hb.nowSec();
      const durationSec =
        duration_minutes != null ? duration_minutes * 60 : undefined;
      const id = await logInterval(child_uid, mode, startTs, durationSec, notes);

      // The reference resets that mode's timer to an inactive entry after a
      // direct log, matching the app's save form. Only do so when no timer
      // for this mode is running, so a retroactive log cannot kill one.
      const doc = await getDoc(child_uid);
      if (!timerOf(doc, mode)?.active) {
        const nowMs = Date.now();
        await setTimerEntry(child_uid, [
          [
            mode,
            {
              active: false,
              paused: false,
              timestamp: { seconds: dbl(nowMs / 1000) },
              local_timestamp: dbl(nowMs / 1000),
              startTime: dbl(nowMs),
              duration: dbl(durationSec ?? 0),
              notes: "",
              uuid: sharedUuid(doc),
            },
          ],
        ]);
      }

      return ok({
        success: true,
        message: `Logged ${mode} for child ${child_uid}`,
        mode,
        start_time: timestampToLocalIso(startTs, hb.tz),
        duration_minutes: duration_minutes ?? null,
        interval_id: id,
      });
    },
  );

  server.registerTool(
    "start_activity",
    {
      description:
        "Start an activity timer. If the same mode is already running, " +
        "passing start_time moves its start; another active mode is an error " +
        "(use switch_activity).",
      inputSchema: z.object({
        child_uid: z.string(),
        mode: MODE,
        start_time: z.string().optional(),
        notes: z.string().optional(),
      }),
    },
    async ({ child_uid, mode, start_time, notes }) => {
      await hb.validateChild(child_uid);
      const doc = await getDoc(child_uid);
      const active = activeMode(doc);
      const nowMs = Date.now();
      const now = nowMs / 1000;
      const requestedMs = start_time
        ? isoToTimestamp(start_time, hb.tz) * 1000
        : undefined;

      if (active === mode) {
        const timer = timerOf(doc, mode)!;
        if (requestedMs == null) {
          if (notes != null) {
            await hb.db.updateDoc(`activities/${child_uid}`, {
              [`timer.${mode}.notes`]: notes,
              [`timer.${mode}.timestamp`]: { seconds: dbl(now) },
              [`timer.${mode}.local_timestamp`]: dbl(now),
            });
          }
          return ok({
            success: false,
            message:
              `${mode} timer is already running; ignoring start request` +
              (notes != null ? " (note updated)" : ""),
            mode,
            start_time:
              timer.startTime != null
                ? timestampToLocalIso(Number(timer.startTime) / 1000, hb.tz)
                : null,
          });
        }
        if (timer.paused && timer.endTime != null && requestedMs > Number(timer.endTime)) {
          throw new Error("start_time must not be after the paused activity end time");
        }
        const updates: Record<string, unknown> = {
          [`timer.${mode}.startTime`]: dbl(requestedMs),
          [`timer.${mode}.timestamp`]: { seconds: dbl(now) },
          [`timer.${mode}.local_timestamp`]: dbl(now),
        };
        if (timer.paused && timer.endTime != null) {
          updates[`timer.${mode}.duration`] = dbl(
            activityDurationSec(requestedMs, Number(timer.endTime)),
          );
        }
        if (notes != null) updates[`timer.${mode}.notes`] = notes;
        await hb.db.updateDoc(`activities/${child_uid}`, updates);
        return ok({
          success: true,
          message: `${mode} timer start adjusted for child ${child_uid}`,
          mode,
          start_time: timestampToLocalIso(requestedMs / 1000, hb.tz),
        });
      }
      if (active != null) {
        throw new Error(`${active} is already active; use switch_activity`);
      }

      await setTimerEntry(child_uid, [
        [
          mode,
          {
            active: true,
            paused: false,
            timestamp: { seconds: dbl(now) },
            local_timestamp: dbl(now),
            startTime: dbl(requestedMs ?? nowMs),
            duration: dbl(0),
            notes: notes ?? "",
            uuid: sharedUuid(doc),
          },
        ],
      ]);

      return ok({
        success: true,
        message: `Started ${mode} timer for child ${child_uid}`,
        mode,
        start_time: timestampToLocalIso((requestedMs ?? nowMs) / 1000, hb.tz),
      });
    },
  );

  server.registerTool(
    "pause_activity",
    {
      description: "Pause the active activity timer for a mode.",
      inputSchema: z.object({ child_uid: z.string(), mode: MODE }),
    },
    async ({ child_uid, mode }) => {
      await hb.validateChild(child_uid);
      const doc = await getDoc(child_uid);
      const timer = timerOf(doc, mode);
      if (!timer?.active || timer.paused) {
        return ok({ success: false, message: `${mode} timer is not running` });
      }
      const nowMs = Date.now();
      const now = nowMs / 1000;
      const duration = activityDurationSec(Number(timer.startTime), nowMs);
      await patchTimerFields(child_uid, mode, {
            active: true,
            paused: true,
            timestamp: { seconds: dbl(now) },
            local_timestamp: dbl(now),
            duration: dbl(duration),
            endTime: dbl(Number(timer.startTime) + duration * 1000),
      });
      return ok({
        success: true,
        message: `Paused ${mode} timer for child ${child_uid}`,
        mode,
        duration_minutes: duration / 60,
      });
    },
  );

  server.registerTool(
    "resume_activity",
    {
      description:
        "Resume a paused activity timer. Paused wall-clock time counts, " +
        "matching the app.",
      inputSchema: z.object({ child_uid: z.string(), mode: MODE }),
    },
    async ({ child_uid, mode }) => {
      await hb.validateChild(child_uid);
      const doc = await getDoc(child_uid);
      const timer = timerOf(doc, mode);
      if (!timer?.active || !timer.paused) {
        return ok({ success: false, message: `${mode} timer is not paused` });
      }
      const nowMs = Date.now();
      const now = nowMs / 1000;
      const duration = activityDurationSec(Number(timer.startTime), nowMs);
      await patchTimerFields(child_uid, mode, {
            active: true,
            paused: false,
            timestamp: { seconds: dbl(now) },
            local_timestamp: dbl(now),
            duration: dbl(duration),
      });
      return ok({
        success: true,
        message: `Resumed ${mode} timer for child ${child_uid}`,
        mode,
        duration_minutes: duration / 60,
      });
    },
  );

  server.registerTool(
    "complete_activity",
    {
      description:
        "Complete the activity timer for a mode and save it to history. " +
        "Optional start_time / duration_minutes / notes override the timer's.",
      inputSchema: z.object({
        child_uid: z.string(),
        mode: MODE,
        start_time: z.string().optional(),
        duration_minutes: z.number().nonnegative().optional(),
        notes: z.string().optional(),
      }),
    },
    async ({ child_uid, mode, start_time, duration_minutes, notes }) => {
      await hb.validateChild(child_uid);
      const doc = await getDoc(child_uid);
      const timer = timerOf(doc, mode);
      if (!timer?.active) {
        return ok({ success: false, message: `${mode} timer is not active` });
      }

      const startTs = start_time
        ? isoToTimestamp(start_time, hb.tz)
        : Number(timer.startTime) / 1000;

      let durationSec: number;
      if (duration_minutes != null) durationSec = duration_minutes * 60;
      else if (timer.paused) durationSec = Number(timer.duration ?? 0);
      else durationSec = activityDurationSec(startTs * 1000, Date.now());

      const finalNotes = notes ?? ((timer.notes as string) || undefined);
      const id = await logInterval(child_uid, mode, startTs, durationSec, finalNotes);
      await resetTimer(child_uid, mode, timer, durationSec);

      return ok({
        success: true,
        message: `Completed ${mode} for child ${child_uid}`,
        mode,
        start_time: timestampToLocalIso(startTs, hb.tz),
        duration_minutes: durationSec / 60,
        interval_id: id,
      });
    },
  );

  server.registerTool(
    "cancel_activity",
    {
      description: "Cancel the activity timer for a mode without saving.",
      inputSchema: z.object({ child_uid: z.string(), mode: MODE }),
    },
    async ({ child_uid, mode }) => {
      await hb.validateChild(child_uid);
      const doc = await getDoc(child_uid);
      const timer = timerOf(doc, mode);
      if (!timer?.active) {
        return ok({ success: false, message: `${mode} timer is not active` });
      }
      const duration = timer.paused
        ? Number(timer.duration ?? 0)
        : activityDurationSec(Number(timer.startTime), Date.now());
      await resetTimer(child_uid, mode, timer, duration);
      return ok({
        success: true,
        message: `Cancelled ${mode} timer for child ${child_uid}`,
        mode,
      });
    },
  );

  server.registerTool(
    "switch_activity",
    {
      description:
        "Reassign the currently running activity timer to another mode, " +
        "keeping its start time and elapsed duration.",
      inputSchema: z.object({ child_uid: z.string(), mode: MODE }),
    },
    async ({ child_uid, mode }) => {
      await hb.validateChild(child_uid);
      const doc = await getDoc(child_uid);
      const source = activeMode(doc);
      if (source == null || source === mode) {
        return ok({
          success: false,
          message:
            source == null
              ? "No activity timer is running"
              : `${mode} is already the active activity`,
        });
      }
      const timer = timerOf(doc, source)!;
      const nowMs = Date.now();
      const now = nowMs / 1000;
      const duration = timer.paused
        ? Number(timer.duration ?? 0)
        : activityDurationSec(Number(timer.startTime), nowMs);

      const target: Record<string, unknown> = {
        active: true,
        paused: Boolean(timer.paused),
        timestamp: { seconds: dbl(now) },
        local_timestamp: dbl(now),
        startTime: dbl(Number(timer.startTime)),
        duration: dbl(duration),
        notes: (timer.notes as string) ?? "",
        uuid: (timer.uuid as string) ?? shortId(),
      };
      if (timer.paused && timer.endTime != null) {
        target.endTime = dbl(Number(timer.endTime));
      }

      await setTimerEntry(child_uid, [
        [
          source,
          {
            active: false,
            paused: false,
            timestamp: { seconds: dbl(now) },
            local_timestamp: dbl(now),
            startTime: dbl(nowMs),
          },
        ],
        [mode, target],
      ]);

      return ok({
        success: true,
        message: `Switched activity timer from ${source} to ${mode}`,
        from_mode: source,
        mode,
        duration_minutes: duration / 60,
      });
    },
  );

  server.registerTool(
    "get_activity_history",
    {
      description:
        "Get activity history for a child, optionally filtered to one mode. " +
        "Dates are YYYY-MM-DD and inclusive on both ends; start_date defaults " +
        "to 7 days ago and end_date to now.",
      inputSchema: z.object({
        child_uid: z.string(),
        mode: MODE.optional(),
        start_date: z.string().optional(),
        end_date: z.string().optional(),
      }),
    },
    async ({ child_uid, mode, start_date, end_date }) => {
      await hb.validateChild(child_uid);
      const { start, end } = hb.resolveRange(start_date, end_date, 7);
      const intervals = await hb.getIntervals(
        "activities",
        child_uid,
        "intervals",
        start,
        end,
      );
      const result = intervals
        .filter((i) => mode == null || i.mode === mode)
        .map((i) => ({
          interval_id: i.__id,
          mode: (i.mode as string) ?? null,
          start_time: timestampToLocalIso(i.start as number, hb.tz),
          duration_minutes:
            i.duration != null ? Number(i.duration) / 60 : null,
          notes: (i.notes as string) || null,
          is_multi_entry: i.__multi,
        }));
      return ok(result);
    },
  );
}
