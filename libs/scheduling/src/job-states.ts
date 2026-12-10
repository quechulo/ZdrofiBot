export const JOB_STATES = [
  "SCHEDULED",
  "ARMED",
  "FIRING",
  "VERIFYING",
  "BOOKED",
  "WAITLISTED",
  "FULL",
  "FAILED",
  "MISSED",
  "CANCELLED",
] as const;

export type JobState = (typeof JOB_STATES)[number];

/** A job found this late is still fired once; later than this it's MISSED. */
export const FIRE_LATE_LIMIT_MS = 2 * 60_000;

/** States in which the fire worker may be sending or checking a booking right now. */
export const IN_PROGRESS_STATES = ["FIRING", "VERIFYING"] as const satisfies readonly JobState[];
