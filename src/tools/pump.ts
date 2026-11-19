import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { DELETE_FIELD, Huckleberry, dbl } from "../huckleberry";
import { escapeFieldPathSegment, intervalId } from "../firestore";
import { isSafeDocumentId, isSafeRecordId, parseRecordId, recordPath } from "../record-id";
import { isoToTimestamp, timestampToLocalIso } from "../tz";
import { ok } from "./util";

const UNITS = z.enum(["oz", "ml"]);
const AMOUNT = z.number().nonnegative().finite();

function roundAmount(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

function roundMinutes(sec: number): number {
  return Math.round((sec / 60) * 100) / 100;
}

function formatPumpRecord(
  id: string,
  data: Record<string, unknown>,
  isMulti: boolean,
  tz: string,
) {
  const startTs = Number(data.start);
  const durationSec = typeof data.duration === "number" ? data.duration : null;
  const leftAmount =
    typeof data.leftAmount === "number" ? roundAmount(data.leftAmount) : null;
  const rightAmount =
    typeof data.rightAmount === "number" ? roundAmount(data.rightAmount) : null;
  const totalAmount =
    leftAmount != null || rightAmount != null
      ? roundAmount((leftAmount ?? 0) + (rightAmount ?? 0))
      : null;

  return {
    interval_id: id,
    start_time: timestampToLocalIso(startTs, tz),
    end_time:
      durationSec != null
        ? timestampToLocalIso(startTs + durationSec, tz)
        : null,
    duration_minutes: durationSec != null ? roundMinutes(durationSec) : null,
    entry_mode: (data.entryMode as string) ?? "leftright",
    left_amount: leftAmount,
    right_amount: rightAmount,
    total_amount: totalAmount,
    units: (data.units as string) ?? null,
    notes: (data.notes as string) || null,
    is_multi_entry: isMulti,
  };
}

function resolvePumpAmountsForLog(args: {
  total_amount?: number;
  left_amount?: number;
  right_amount?: number;
}): { entryMode: "total" | "leftright"; leftAmount: number; rightAmount: number } {
  if (args.total_amount !== undefined) {
    if (args.left_amount !== undefined || args.right_amount !== undefined) {
      throw new Error(
        "Provide either total_amount or left_amount/right_amount, not both",
      );
    }
    // Huckleberry stores `total` entries split evenly across leftAmount and
    // rightAmount so leftAmount + rightAmount equals the entered total.
    const half = args.total_amount / 2;
    return { entryMode: "total", leftAmount: half, rightAmount: half };
  }

  if (args.left_amount === undefined && args.right_amount === undefined) {
    throw new Error(
      "Must provide either total_amount OR at least one of left_amount / right_amount",
    );
  }

  return {
    entryMode: "leftright",
    leftAmount: args.left_amount ?? 0,
    rightAmount: args.right_amount ?? 0,
  };
}

export function registerPumpTools(server: McpServer, hb: Huckleberry) {
  server.registerTool(
    "get_pump_history",
    {
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["huckleberry"] }] },
      description:
        "List pumping history for a child. Dates are YYYY-MM-DD and inclusive on both ends; " +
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
        "pump",
        child_uid,
        "intervals",
        start,
        end,
      );

      const result = intervals.map((i) =>
        formatPumpRecord(i.__id as string, i, i.__multi, hb.tz),
      );

      return ok(result);
    },
  );

  server.registerTool(
    "log_pump",
    {
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["huckleberry"] }] },
      description:
        "Log (add) a pumping session. Provide either total_amount OR left_amount/right_amount, not both. " +
        "Supports retroactive logging via start_time, and optional duration_minutes or end_time (not both).",
      inputSchema: z.object({
        child_uid: z.string(),
        start_time: z
          .string()
          .optional()
          .describe(
            'ISO datetime (e.g. "2026-08-17T15:47:00"); naive values are read in the configured timezone. Defaults to now.',
          ),
        end_time: z
          .string()
          .optional()
          .describe("Optional ISO end datetime; cannot be used with duration_minutes"),
        duration_minutes: z
          .number()
          .nonnegative()
          .finite()
          .optional()
          .describe("Optional duration in minutes; cannot be used with end_time"),
        total_amount: AMOUNT.optional().describe(
          "Total pumped volume across both sides; cannot be combined with left_amount or right_amount",
        ),
        left_amount: AMOUNT.optional().describe(
          "Volume pumped from the left side",
        ),
        right_amount: AMOUNT.optional().describe(
          "Volume pumped from the right side",
        ),
        units: UNITS.default("oz"),
        notes: z.string().optional(),
      }),
    },
    async ({
      child_uid,
      start_time,
      end_time,
      duration_minutes,
      total_amount,
      left_amount,
      right_amount,
      units,
      notes,
    }) => {
      if (end_time !== undefined && duration_minutes !== undefined) {
        throw new Error(
          "Provide either end_time or duration_minutes, not both",
        );
      }

      const { entryMode, leftAmount, rightAmount } = resolvePumpAmountsForLog({
        total_amount,
        left_amount,
        right_amount,
      });

      await hb.validateChild(child_uid);

      const now = hb.nowSec();
      const startTs = start_time ? isoToTimestamp(start_time, hb.tz) : now;

      let durationSec: number | null = null;
      if (end_time !== undefined) {
        const endTs = isoToTimestamp(end_time, hb.tz);
        durationSec = endTs - startTs;
        if (durationSec < 0) {
          throw new Error("end_time must not precede start_time");
        }
      } else if (duration_minutes !== undefined) {
        durationSec = duration_minutes * 60;
      }

      const startOffset = hb.offset(new Date(startTs * 1000));
      const id = intervalId(now * 1000);

      const doc: Record<string, unknown> = {
        start: dbl(startTs),
        entryMode,
        leftAmount: dbl(leftAmount),
        rightAmount: dbl(rightAmount),
        units,
        offset: startOffset,
        lastUpdated: dbl(now),
      };

      if (durationSec != null) {
        doc.duration = dbl(durationSec);
        doc.end_offset = hb.offset(new Date((startTs + durationSec) * 1000));
      }
      if (notes !== undefined && notes !== "") {
        doc.notes = notes;
      }

      await hb.db.setDoc(`pump/${child_uid}/intervals/${id}`, doc);

      const pumpDoc = await hb.db.getDoc(`pump/${child_uid}`);
      const existingLastStart = (
        pumpDoc?.prefs as Record<string, any> | undefined
      )?.lastPump?.start;

      if (existingLastStart == null || startTs >= Number(existingLastStart)) {
        const lastPump: Record<string, unknown> = {
          start: dbl(startTs),
          entryMode,
          leftAmount: dbl(leftAmount),
          rightAmount: dbl(rightAmount),
          units,
          offset: startOffset,
        };
        if (durationSec != null) {
          lastPump.duration = dbl(durationSec);
        }

        await hb.db.updateDoc(`pump/${child_uid}`, {
          "prefs.lastPump": lastPump,
          "prefs.timestamp": { seconds: dbl(now) },
          "prefs.local_timestamp": dbl(now),
        });
      }

      const formatted = formatPumpRecord(
        id,
        {
          start: startTs,
          duration: durationSec,
          entryMode,
          leftAmount,
          rightAmount,
          units,
          notes: notes || null,
        },
        false,
        hb.tz,
      );

      return ok({
        success: true,
        message: `Pump logged: ${formatted.total_amount}${units} for child ${child_uid}`,
        ...formatted,
      });
    },
  );

  server.registerTool(
    "update_pump",
    {
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["huckleberry"] }] },
      description:
        "Update an existing pumping session. Pass the interval_id reported by get_pump_history or log_pump " +
        "(supports both regular and multi-entry records). Only provided fields are modified; " +
        "pass null for duration_minutes or notes to clear them.",
      inputSchema: z.object({
        child_uid: z.string().refine(isSafeDocumentId, "Invalid child ID"),
        interval_id: z
          .string()
          .refine(isSafeRecordId, "Invalid record ID")
          .describe("The interval_id from get_pump_history or log_pump"),
        start_time: z
          .string()
          .optional()
          .describe("New ISO start datetime"),
        end_time: z
          .string()
          .optional()
          .describe("New ISO end datetime; cannot be used with duration_minutes"),
        duration_minutes: z
          .number()
          .nonnegative()
          .finite()
          .nullable()
          .optional()
          .describe(
            "New duration in minutes, or null to clear duration; cannot be used with end_time",
          ),
        total_amount: AMOUNT.optional().describe(
          "New total pumped volume (switches entry_mode to 'total'); cannot be combined with left_amount or right_amount",
        ),
        left_amount: AMOUNT.optional().describe(
          "New left-side volume (switches entry_mode to 'leftright')",
        ),
        right_amount: AMOUNT.optional().describe(
          "New right-side volume (switches entry_mode to 'leftright')",
        ),
        units: UNITS.optional(),
        notes: z
          .string()
          .nullable()
          .optional()
          .describe("New notes, or null / empty string to clear notes"),
      }),
    },
    async ({
      child_uid,
      interval_id,
      start_time,
      end_time,
      duration_minutes,
      total_amount,
      left_amount,
      right_amount,
      units,
      notes,
    }) => {
      if (end_time !== undefined && duration_minutes !== undefined) {
        throw new Error(
          "Provide either end_time or duration_minutes, not both",
        );
      }
      if (
        total_amount !== undefined &&
        (left_amount !== undefined || right_amount !== undefined)
      ) {
        throw new Error(
          "Provide either total_amount or left_amount/right_amount, not both",
        );
      }
      if (
        start_time === undefined &&
        end_time === undefined &&
        duration_minutes === undefined &&
        total_amount === undefined &&
        left_amount === undefined &&
        right_amount === undefined &&
        units === undefined &&
        notes === undefined
      ) {
        throw new Error("update_pump requires at least one field to update");
      }

      const { documentId, entryKey } = parseRecordId(interval_id);
      const path = recordPath("pump", child_uid, "intervals", documentId);

      await hb.validateChild(child_uid);

      const doc = await hb.db.getDoc(path);
      if (!doc) {
        throw new Error(`Pump record '${interval_id}' not found`);
      }

      let existing: Record<string, unknown>;
      if (entryKey !== undefined) {
        const dataMap = doc.data;
        if (
          !dataMap ||
          typeof dataMap !== "object" ||
          !Object.hasOwn(dataMap, entryKey)
        ) {
          throw new Error(`Pump record '${interval_id}' not found`);
        }
        const entry = (dataMap as Record<string, unknown>)[entryKey];
        if (!entry || typeof entry !== "object") {
          throw new Error(`Pump record '${interval_id}' not found`);
        }
        existing = entry as Record<string, unknown>;
      } else {
        if (doc.multi === true) {
          throw new Error(
            `'${interval_id}' is a multi-entry container; pass '<documentId>#<entryKey>' from get_pump_history`,
          );
        }
        existing = doc;
      }

      const now = hb.nowSec();
      const existingStart = Number(existing.start);
      const effectiveStart =
        start_time !== undefined
          ? isoToTimestamp(start_time, hb.tz)
          : existingStart;

      if (!Number.isFinite(effectiveStart)) {
        throw new Error(`Pump record '${interval_id}' is missing a valid start timestamp`);
      }

      const patch: Record<string, unknown> = {};

      if (start_time !== undefined) {
        patch.start = dbl(effectiveStart);
        patch.offset = hb.offset(new Date(effectiveStart * 1000));
      }

      let effectiveDuration: number | null =
        typeof existing.duration === "number" ? existing.duration : null;

      if (end_time !== undefined) {
        const endTs = isoToTimestamp(end_time, hb.tz);
        const dur = endTs - effectiveStart;
        if (dur < 0) {
          throw new Error("end_time must not precede start_time");
        }
        effectiveDuration = dur;
        patch.duration = dbl(dur);
        patch.end_offset = hb.offset(new Date(endTs * 1000));
      } else if (duration_minutes !== undefined) {
        if (duration_minutes === null) {
          effectiveDuration = null;
          patch.duration = DELETE_FIELD;
          patch.end_offset = DELETE_FIELD;
        } else {
          const dur = duration_minutes * 60;
          effectiveDuration = dur;
          patch.duration = dbl(dur);
          patch.end_offset = hb.offset(
            new Date((effectiveStart + dur) * 1000),
          );
        }
      } else if (start_time !== undefined && effectiveDuration != null) {
        patch.end_offset = hb.offset(
          new Date((effectiveStart + effectiveDuration) * 1000),
        );
      }

      let effectiveEntryMode = (existing.entryMode as string) ?? "leftright";
      let effectiveLeft =
        typeof existing.leftAmount === "number" ? existing.leftAmount : 0;
      let effectiveRight =
        typeof existing.rightAmount === "number" ? existing.rightAmount : 0;

      if (total_amount !== undefined) {
        effectiveEntryMode = "total";
        effectiveLeft = total_amount / 2;
        effectiveRight = total_amount / 2;
        patch.entryMode = "total";
        patch.leftAmount = dbl(effectiveLeft);
        patch.rightAmount = dbl(effectiveRight);
      } else if (left_amount !== undefined || right_amount !== undefined) {
        effectiveEntryMode = "leftright";
        if (left_amount !== undefined) effectiveLeft = left_amount;
        if (right_amount !== undefined) effectiveRight = right_amount;
        patch.entryMode = "leftright";
        patch.leftAmount = dbl(effectiveLeft);
        patch.rightAmount = dbl(effectiveRight);
      }

      let effectiveUnits = (existing.units as string) ?? null;
      if (units !== undefined) {
        effectiveUnits = units;
        patch.units = units;
      }

      let effectiveNotes = (existing.notes as string) || null;
      if (notes !== undefined) {
        if (notes === null || notes === "") {
          effectiveNotes = null;
          patch.notes = DELETE_FIELD;
        } else {
          effectiveNotes = notes;
          patch.notes = notes;
        }
      }

      patch.lastUpdated = dbl(now);

      if (entryKey !== undefined) {
        const prefix = `data.${escapeFieldPathSegment(entryKey)}.`;
        const updates: Record<string, unknown> = { lastUpdated: dbl(now) };
        for (const [k, v] of Object.entries(patch)) {
          updates[`${prefix}${k}`] = v;
        }
        await hb.db.updateDoc(path, updates);
      } else {
        await hb.db.updateDoc(path, patch);
      }

      await hb.refreshLastPointer("pump", child_uid);

      const formatted = formatPumpRecord(
        interval_id,
        {
          start: effectiveStart,
          duration: effectiveDuration,
          entryMode: effectiveEntryMode,
          leftAmount: effectiveLeft,
          rightAmount: effectiveRight,
          units: effectiveUnits,
          notes: effectiveNotes,
        },
        entryKey !== undefined,
        hb.tz,
      );

      return ok({
        success: true,
        message: `Updated pump record ${interval_id} for child ${child_uid}`,
        ...formatted,
      });
    },
  );
}
