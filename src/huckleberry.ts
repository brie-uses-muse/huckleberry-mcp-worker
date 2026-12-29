/**
 * Domain layer: the Huckleberry data model on top of the Firestore REST client.
 *
 * Collection layout, as used by the app:
 *   users/{userUid}                  -> { childList: [{ cid }] }
 *   childs/{childUid}                -> profile
 *   sleep/{childUid}                 -> { timer, prefs }, intervals/{id}
 *   feed/{childUid}                  -> { timer, prefs }, intervals/{id}
 *   diaper/{childUid}                -> { prefs },        intervals/{id}
 *   health/{childUid}                -> { prefs },        data/{id}, types/{id}
 *   pump/{childUid}                  -> { timer, prefs }, intervals/{id}
 *   activities/{childUid}            -> { timer: {mode: entry}, prefs }, intervals/{id}
 *   types/{childUid}                 -> { available_types }, custom/{id}
 *
 * Durations and timestamps in interval documents are seconds.
 */

import {
  DELETE_FIELD,
  Dbl,
  FirestoreClient,
  StructuredFilter,
  dbl,
  escapeFieldPathSegment,
} from "./firestore";
import { dateToTimestamp, endDateToTimestamp, offsetMinutes } from "./tz";

export { DELETE_FIELD, dbl, Dbl };

export interface Child {
  uid: string;
  name: string;
  birth_date: string | null;
}

export class Huckleberry {
  readonly db: FirestoreClient;

  constructor(
    email: string,
    password: string,
    readonly tz: string,
  ) {
    this.db = new FirestoreClient(email, password);
  }

  /** Timezone offset in the "positive west of UTC" form the app stores. */
  offset(at: Date = new Date()): Dbl {
    return dbl(offsetMinutes(this.tz, at));
  }

  nowSec(): number {
    return Date.now() / 1000;
  }

  // --- children -------------------------------------------------------------

  async getChildren(): Promise<Child[]> {
    await this.db.ensureAuth();

    const user = await this.db.getDoc(`users/${this.db.userUid}`);
    if (!user) return [];

    const childList = user.childList as Array<{ cid?: string }> | undefined;
    if (!Array.isArray(childList)) return [];

    const children: Child[] = [];

    for (const entry of childList) {
      const cid = entry?.cid;
      if (!cid) continue;

      const doc = await this.db.getDoc(`childs/${cid}`);
      if (!doc) continue;

      children.push({
        uid: cid,
        name:
          (doc.name as string) || (doc.childsName as string) || "Unknown",
        // The Python server read a `birthDate` key that the backend never
        // returns, so every child reported a null birth date.
        birth_date: (doc.birthdate as string) ?? null,
      });
    }

    return children;
  }

  async validateChild(childUid: string): Promise<void> {
    const children = await this.getChildren();
    const uids = children.map((c) => c.uid);

    if (!uids.includes(childUid)) {
      throw new Error(
        `Invalid child_uid '${childUid}'. Valid UIDs: ${uids.join(", ")}`,
      );
    }
  }

  // --- date ranges ----------------------------------------------------------

  /**
   * Resolve an optional YYYY-MM-DD range into a half-open [start, end) window
   * of Unix timestamps. `end_date` covers the whole day, so a single-day range
   * (start_date == end_date) returns that day's records.
   */
  resolveRange(
    startDate: string | undefined,
    endDate: string | undefined,
    defaultDays: number,
  ): { start: number; end: number } {
    const now = Date.now() / 1000;

    const start = startDate
      ? dateToTimestamp(startDate, this.tz)
      : Math.floor(now - defaultDays * 86400);

    const end = endDate ? endDateToTimestamp(endDate, this.tz) : Math.floor(now);

    return { start, end };
  }

  /**
   * Fetch interval documents in a time window.
   *
   * Records are stored two ways: ordinary documents with a top-level `start`,
   * and "multi" batch documents holding many entries under `data`, whose nested
   * starts cannot be filtered server-side. Both are collected, then merged and
   * sorted.
   */
  async getIntervals(
    collection: string,
    childUid: string,
    subcollection: string,
    start: number,
    end: number,
  ): Promise<Array<Record<string, unknown> & { __multi: boolean }>> {
    const parent = `${collection}/${childUid}`;
    const out: Array<Record<string, unknown> & { __multi: boolean }> = [];

    const rangeFilters: StructuredFilter[] = [
      { field: "start", op: "GREATER_THAN_OR_EQUAL", value: start },
      { field: "start", op: "LESS_THAN", value: end },
    ];

    const regular = await this.db.runQuery(
      parent,
      subcollection,
      rangeFilters,
      "start",
    );

    for (const doc of regular) {
      if (doc.multi) continue;
      out.push({ ...doc, __multi: false });
    }

    const multi = await this.db.runQuery(parent, subcollection, [
      { field: "multi", op: "EQUAL", value: true },
    ]);

    for (const doc of multi) {
      const data = doc.data;
      if (!data || typeof data !== "object") continue;

      for (const [key, entry] of Object.entries(
        data as Record<string, unknown>,
      )) {
        if (!entry || typeof entry !== "object") continue;

        const e = entry as Record<string, unknown>;
        const entryStart = e.start;
        if (typeof entryStart !== "number") continue;
        if (entryStart < start || entryStart >= end) continue;

        // A batched entry is addressed as "<documentId>#<entryKey>", since it
        // is a field inside a document rather than a document of its own.
        out.push({
          ...e,
          __id: `${doc.__id}#${key}`,
          __multi: true,
        });
      }
    }

    out.sort(
      (a, b) => ((a.start as number) ?? 0) - ((b.start as number) ?? 0),
    );

    return out;
  }

  // --- timer state ----------------------------------------------------------

  /** Read the `timer` map from a tracker document. */
  async getTimer(
    collection: string,
    childUid: string,
  ): Promise<Record<string, any> | null> {
    const doc = await this.db.getDoc(`${collection}/${childUid}`);
    if (!doc) return null;
    return (doc.timer as Record<string, any>) ?? {};
  }

  // --- deletion -------------------------------------------------------------

  /**
   * Permanently remove one record.
   *
   * `recordId` is the `interval_id` reported by the history tools. A batched
   * entry carries the composite form "<documentId>#<entryKey>" and is removed
   * as a field of its parent document rather than as a document.
   */
  async deleteRecord(
    type: TrackerType,
    childUid: string,
    recordId: string,
  ): Promise<void> {
    const { collection, sub } = TRACKERS[type];

    if (recordId.includes("#")) {
      const [docId, entryKey] = recordId.split("#");
      await this.db.updateDoc(`${collection}/${childUid}/${sub}/${docId}`, {
        [`data.${escapeFieldPathSegment(entryKey)}`]: DELETE_FIELD,
      });
    } else {
      await this.db.deleteDoc(`${collection}/${childUid}/${sub}/${recordId}`);
    }

    await this.refreshLastPointer(type, childUid);
  }

  /**
   * Repoint `prefs.last*` at the newest surviving record.
   *
   * The app reads these fields directly, so deleting the most recent record
   * without repointing leaves it displaying a record that no longer exists.
   * Batched entries carry no top-level `start` and so cannot win this query;
   * the pointer is a convenience, not the source of truth.
   */
  /** Read one record by interval_id, including batched entries. */
  async getRecord(
    type: TrackerType,
    childUid: string,
    recordId: string,
  ): Promise<Record<string, any> | null> {
    const { collection, sub } = TRACKERS[type];
    if (recordId.includes("#")) {
      const [docId, entryKey] = recordId.split("#");
      const doc = await this.db.getDoc(
        `${collection}/${childUid}/${sub}/${docId}`,
      );
      const entry = (doc?.data as Record<string, any> | undefined)?.[entryKey];
      return entry && typeof entry === "object" ? entry : null;
    }
    return this.db.getDoc(`${collection}/${childUid}/${sub}/${recordId}`);
  }

  /**
   * Apply field updates to one record. Keys are segment arrays relative to
   * the record (e.g. ["details", "notes"]); batched entries are addressed
   * under their parent document's `data` map.
   */
  async updateRecordFields(
    type: TrackerType,
    childUid: string,
    recordId: string,
    updates: Array<{
      segments: string[];
      value: unknown;
    }>,
  ): Promise<void> {
    const { collection, sub } = TRACKERS[type];
    if (recordId.includes("#")) {
      const [docId, entryKey] = recordId.split("#");
      await this.db.updateDocSegments(
        `${collection}/${childUid}/${sub}/${docId}`,
        updates.map((u) => ({
          segments: ["data", entryKey, ...u.segments],
          value: u.value as never,
        })),
      );
    } else {
      await this.db.updateDocSegments(
        `${collection}/${childUid}/${sub}/${recordId}`,
        updates.map((u) => ({ segments: u.segments, value: u.value as never })),
      );
    }
    await this.refreshLastPointer(type, childUid);
  }

  async refreshLastPointer(
    type: TrackerType,
    childUid: string,
  ): Promise<void> {
    const { collection, sub } = TRACKERS[type];
    const path = `${collection}/${childUid}`;
    const now0 = this.nowSec();
    const stamps0 = {
      "prefs.timestamp": { seconds: dbl(now0) },
      "prefs.local_timestamp": dbl(now0),
    };
    const off = (r: Record<string, any>) =>
      dbl(Number(r.offset ?? offsetMinutes(this.tz)));

    // Diaper and potty share intervals but keep separate pointers.
    if (type === "diaper") {
      const recent = await this.db.runQuery(path, sub, [], "start", {
        direction: "DESCENDING",
        limit: 50,
      });
      const updates: Record<string, unknown> = { ...stamps0 };
      const lastDiaper = recent.find((r) => !r.isPotty);
      const lastPotty = recent.find((r) => r.isPotty);
      if (lastDiaper) {
        updates["prefs.lastDiaper"] = {
          start: dbl(Number(lastDiaper.start)),
          mode: (lastDiaper.mode as string) ?? "pee",
          offset: off(lastDiaper),
        };
      }
      if (lastPotty) {
        updates["prefs.lastPotty"] = {
          start: dbl(Number(lastPotty.start)),
          mode: (lastPotty.mode as string) ?? "dry",
          offset: off(lastPotty),
        };
      }
      if (lastDiaper || lastPotty) await this.db.updateDoc(path, updates);
      return;
    }

    // Activities keep one pointer per mode.
    if (type === "activity") {
      const updates: Record<string, unknown> = { ...stamps0 };
      let any = false;
      for (const [mode, field] of Object.entries(ACTIVITY_LAST_FIELD)) {
        const rows = await this.db.runQuery(
          path,
          sub,
          [{ field: "mode", op: "EQUAL", value: mode }],
          "start",
          { direction: "DESCENDING", limit: 1 },
        );
        const r = rows[0];
        if (!r) continue;
        any = true;
        const entry: Record<string, unknown> = {
          start: dbl(Number(r.start)),
          offset: off(r),
        };
        if (r.duration != null) {
          entry.duration = dbl(Number(r.duration));
          entry.end_offset = off(r);
        }
        updates[`prefs.${field}`] = entry;
      }
      if (any) await this.db.updateDoc(path, updates);
      return;
    }

    // Feed modes keep separate pointers; refresh each from its own newest.
    if (type === "feed") {
      const updates: Record<string, unknown> = { ...stamps0 };
      let any = false;
      for (const mode of ["breast", "bottle", "solids"]) {
        const rows = await this.db.runQuery(
          path,
          sub,
          [{ field: "mode", op: "EQUAL", value: mode }],
          "start",
          { direction: "DESCENDING", limit: 1 },
        );
        const r = rows[0];
        if (!r) continue;
        any = true;
        const start = Number(r.start);
        if (mode === "solids") {
          const lastSolid: Record<string, unknown> = {
            mode: "solids",
            start: dbl(start),
            foods: r.foods ?? {},
            offset: off(r),
          };
          if (r.reactions != null) lastSolid.reactions = r.reactions;
          if (r.notes != null) lastSolid.notes = r.notes;
          updates["prefs.lastSolid"] = lastSolid;
        } else if (mode === "bottle") {
          updates["prefs.lastBottle"] = {
            mode: "bottle",
            start,
            amount: dbl(Number(r.amount ?? 0)),
            units: (r.units as string) ?? "oz",
            bottleType: (r.bottleType as string) ?? "Formula",
            offset: off(r),
          };
        } else {
          const left = Number(r.leftDuration ?? 0);
          const right = Number(r.rightDuration ?? 0);
          updates["prefs.lastNursing"] = {
            mode: "breast",
            start,
            duration: dbl(left + right),
            leftDuration: dbl(left),
            rightDuration: dbl(right),
            offset: off(r),
          };
          updates["prefs.lastSide"] = {
            start,
            lastSide: (r.lastSide as string) ?? "left",
          };
        }
      }
      if (any) await this.db.updateDoc(path, updates);
      return;
    }

    // Growth, medicine and temperature share one subcollection, so the
    // newest surviving record of the deleted kind is a mode-filtered query;
    // an unfiltered one could repoint at a record of a different kind.
    const modeFilter: StructuredFilter[] =
      type === "growth" || type === "medicine" || type === "temperature"
        ? [{ field: "mode", op: "EQUAL", value: type === "medicine" ? "medication" : type }]
        : [];

    const newest = await this.db.runQuery(
      `${collection}/${childUid}`,
      sub,
      modeFilter,
      "start",
      { direction: "DESCENDING", limit: 1 },
    );

    const last = newest[0];
    if (!last) return;

    const now = this.nowSec();
    const start = Number(last.start);
    const offset = dbl(Number(last.offset ?? offsetMinutes(this.tz)));

    const stamps = {
      "prefs.timestamp": { seconds: dbl(now) },
      "prefs.local_timestamp": dbl(now),
    };

    if (type === "sleep") {
      await this.db.updateDoc(path, {
        "prefs.lastSleep": {
          start,
          duration: Number(last.duration ?? 0),
          offset,
        },
        ...stamps,
      });
      return;
    }

    if (type === "growth") {
      const { __id, ...entry } = last;
      await this.db.updateDoc(path, {
        "prefs.lastGrowthEntry": entry,
        ...stamps,
      });
      return;
    }

    if (type === "pump") {
      const lastPump: Record<string, unknown> = {
        start: dbl(start),
        entryMode: (last.entryMode as string) ?? "total",
        leftAmount: dbl(Number(last.leftAmount ?? 0)),
        rightAmount: dbl(Number(last.rightAmount ?? 0)),
        units: (last.units as string) ?? "ml",
        offset,
      };
      if (last.duration != null) {
        lastPump.duration = dbl(Number(last.duration));
      }
      await this.db.updateDoc(path, {
        "prefs.lastPump": lastPump,
        ...stamps,
      });
      return;
    }

    if (type === "medicine" || type === "temperature") {
      // The last* summary is the history row plus its document id and the
      // health metadata fields; rebuild it the way the log tools write it.
      const { __id, ...entry } = last;
      const summary: Record<string, unknown> = {
        ...entry,
        _id: __id,
        type: "health",
        multientry_key: null,
      };
      if (type === "medicine") summary.isNight = false;
      await this.db.updateDoc(path, {
        [type === "medicine" ? "prefs.lastMedication" : "prefs.lastTemperature"]:
          summary,
        ...stamps,
      });
      return;
    }

  }
}

/** Where each record type lives in Firestore. */
export const TRACKERS = {
  sleep: { collection: "sleep", sub: "intervals" },
  feed: { collection: "feed", sub: "intervals" },
  diaper: { collection: "diaper", sub: "intervals" },
  growth: { collection: "health", sub: "data" },
  pump: { collection: "pump", sub: "intervals" },
  // Medicine and temperature rows share the health `data` subcollection with
  // growth, told apart by their `mode` field.
  medicine: { collection: "health", sub: "data" },
  temperature: { collection: "health", sub: "data" },
  activity: { collection: "activities", sub: "intervals" },
} as const;

export type TrackerType = keyof typeof TRACKERS;

export const ACTIVITY_MODES = [
  "bath",
  "tummyTime",
  "storyTime",
  "screenTime",
  "skinToSkin",
  "outdoorPlay",
  "indoorPlay",
  "brushTeeth",
] as const;

export type ActivityMode = (typeof ACTIVITY_MODES)[number];

export const ACTIVITY_LAST_FIELD: Record<ActivityMode, string> = {
  bath: "lastBath",
  brushTeeth: "lastBrushTeeth",
  indoorPlay: "lastIndoorPlay",
  outdoorPlay: "lastOutdoorPlay",
  screenTime: "lastScreenTime",
  skinToSkin: "lastSkinToSkin",
  storyTime: "lastStoryTime",
  tummyTime: "lastTummyTime",
};

/**
 * The all-false detail checkboxes the app attaches to every sleep record.
 * A free-text note rides along as `details.notes` when one is given. The
 * reference model (FirebaseSleepDetails) has notes as an optional field,
 * absent when unset, so it is only added when provided.
 */
export function emptySleepDetails(notes?: string): Record<string, unknown> {
  return {
    ...(notes != null ? { notes } : {}),
    startSleepCondition: {
      happy: false,
      longTimeToFallAsleep: false,
      "10-20_minutes": false,
      upset: false,
      under_10_minutes: false,
    },
    sleepLocations: {
      car: false,
      nursing: false,
      wornOrHeld: false,
      stroller: false,
      coSleep: false,
      nextToCarer: false,
      onOwnInBed: false,
      bottle: false,
      swing: false,
    },
    endSleepCondition: {
      happy: false,
      wokeUpChild: false,
      upset: false,
    },
  };
}
