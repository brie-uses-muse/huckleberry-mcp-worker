import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { ACTIVITY_MODES, Huckleberry } from "../huckleberry";
import { timestampToLocalIso } from "../tz";
import { ok } from "./util";

/**
 * Read-only timer state across trackers, so a caller can check before
 * starting a timer (start_* does not guard against doubles everywhere).
 *
 * Units differ per tracker, as stored by the app: sleep and pump/activity
 * timer start/end are milliseconds; feeding timerStartTime/feedStartTime
 * are seconds with banked left/right durations in seconds.
 */

interface TimerStatus {
  active: boolean;
  paused: boolean;
  start_time: string | null;
  elapsed_minutes: number | null;
  [key: string]: unknown;
}

export function registerTimerTools(server: McpServer, hb: Huckleberry) {
  const inactive: TimerStatus = {
    active: false,
    paused: false,
    start_time: null,
    elapsed_minutes: null,
  };

  function msStatus(
    timer: Record<string, any> | null,
    startField: string,
    endField: string,
  ): TimerStatus {
    if (!timer?.active) return { ...inactive };
    const startMs = timer[startField] != null ? Number(timer[startField]) : null;
    const endMs =
      timer.paused && timer[endField] != null
        ? Number(timer[endField])
        : Date.now();
    return {
      active: true,
      paused: Boolean(timer.paused),
      start_time:
        startMs != null ? timestampToLocalIso(startMs / 1000, hb.tz) : null,
      elapsed_minutes:
        startMs != null ? Math.max(0, (endMs - startMs) / 60000) : null,
    };
  }

  server.registerTool(
    "get_timer_status",
    {
      description:
        "Read current timer state for sleep, feeding, pump and activities: " +
        "whether each is active/paused, when it started, and elapsed minutes. " +
        "Check this before starting a timer to avoid overwriting a running one.",
      inputSchema: z.object({ child_uid: z.string() }),
    },
    async ({ child_uid }) => {
      await hb.validateChild(child_uid);

      const [sleepTimer, feedTimer, pumpTimer, activitiesDoc] =
        await Promise.all([
          hb.getTimer("sleep", child_uid),
          hb.getTimer("feed", child_uid),
          hb.getTimer("pump", child_uid),
          hb.db.getDoc(`activities/${child_uid}`),
        ]);

      const sleep = {
        ...msStatus(sleepTimer, "timerStartTime", "timerEndTime"),
        notes: (sleepTimer?.details?.notes as string) ?? null,
      };

      let feeding: TimerStatus;
      if (!feedTimer?.active) {
        feeding = { ...inactive, active_side: null };
      } else {
        const now = hb.nowSec();
        let left = Number(feedTimer.leftDuration ?? 0);
        let right = Number(feedTimer.rightDuration ?? 0);
        const side = feedTimer.activeSide ?? feedTimer.lastSide ?? "left";
        if (!feedTimer.paused && feedTimer.timerStartTime != null) {
          const elapsed = now - Number(feedTimer.timerStartTime);
          if (side === "left") left += elapsed;
          else if (side === "right") right += elapsed;
        }
        const startSec =
          feedTimer.feedStartTime != null
            ? Number(feedTimer.feedStartTime)
            : feedTimer.timerStartTime != null
              ? Number(feedTimer.timerStartTime)
              : null;
        feeding = {
          active: true,
          paused: Boolean(feedTimer.paused),
          start_time:
            startSec != null ? timestampToLocalIso(startSec, hb.tz) : null,
          elapsed_minutes: (left + right) / 60,
          active_side: feedTimer.paused ? null : side,
          left_duration_minutes: left / 60,
          right_duration_minutes: right / 60,
          notes: (feedTimer.notes as string) ?? null,
        };
      }

      const pump = {
        ...msStatus(pumpTimer, "startTime", "endTime"),
        units: (pumpTimer?.units as string) ?? null,
      };

      const activityTimers =
        (activitiesDoc?.timer as Record<string, any>) ?? {};
      const activities: Record<string, TimerStatus> = {};
      for (const mode of ACTIVITY_MODES) {
        const t = activityTimers[mode] as Record<string, any> | undefined;
        if (t?.active) {
          activities[mode] = {
            ...msStatus(t, "startTime", "endTime"),
            notes: (t.notes as string) || null,
          };
        }
      }

      return ok({
        child_uid,
        sleep,
        feeding,
        pump,
        activities,
        any_active:
          sleep.active ||
          feeding.active ||
          pump.active ||
          Object.keys(activities).length > 0,
      });
    },
  );
}
