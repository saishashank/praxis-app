// D-1913: the nightly health state every pick outlet reads. Types only, so a page can depend on the shape without the
// module that builds it. A missing record is Failed (fail closed): the reader never returns null.
export type NightHealthState = "complete" | "reduced" | "failed";

export type NightHealthView = {
  /** The night the state is about (the latest closed session by the calendar). */
  readonly d: string;
  readonly state: NightHealthState;
  /** Fixed plain-word reasons, empty when complete. */
  readonly reasons: readonly string[];
  /** The stored replay check has not landed yet (before 07:00 the night still shows as complete). */
  readonly parityPending: boolean;
  /** The newest earlier night that was complete, for the "for reference" link; null when none is stored. */
  readonly lastCompleteD: string | null;
};
