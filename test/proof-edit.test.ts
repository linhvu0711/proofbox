import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vitest";
import { editProof, shortCheck } from "../src/proof/proof-edit.ts";

describe("Proof edit", () => {
  // A 300 s Recording from 1000 to 1300, on a Mac screen of the Proof
  // width.
  const recording = {
    dir: "/var/lib/proofbox/recordings/1",
    start: 1000,
    stop: 1300,
    width: 1440,
    height: 900,
  };
  const stillProbe =
    "Duration: 00:05:00.00\nlavfi.freezedetect.freeze_start: 0\n";
  const tagOf = (probe: string, actionLog: string) =>
    Effect.map(
      editProof({ probe, actionLog, recording, os: "macos" }),
      (edit) => edit._tag,
    );

  it("a probe under 3 s with no Still part asks for a short check", () => {
    // Given
    const probes = [
      "Duration: 00:00:02.50\n",
      "Duration: 00:00:00.20\n",
      "Duration: 00:00:03.00\n",
      "Duration: 00:00:02.50\nlavfi.freezedetect.freeze_start: 0\n",
    ];
    // When
    const thresholds = probes.map((probe) => shortCheck(probe));
    // Then
    expect(thresholds).toEqual([0.625, 0.1, undefined, undefined]);
  });

  it.effect(
    "a click that changed too little for the screen check makes an edit",
    () =>
      Effect.gen(function* () {
        // Given: a 300 s Recording with one freeze from 0 and no end, as a
        // 44x24 switch flip gives, and one click between two Step marks
        const actionLog =
          '{"t":1004,"kind":"mark","x":0,"y":0,"step":1}\n' +
          '{"t":1005,"kind":"click","x":720,"y":450}\n' +
          '{"t":1006,"kind":"mark","x":0,"y":0,"step":2}\n';
        // When
        const tag = yield* tagOf(stillProbe, actionLog);
        // Then
        expect(tag).toBe("Edit");
      }),
  );

  it.effect("a key that started a page load under 1 s makes an edit", () =>
    Effect.gen(function* () {
      // Given: 0.467 s of seen change, right after a key
      // When
      const tag = yield* tagOf(
        "Duration: 00:05:00.00\nlavfi.freezedetect.freeze_start: 0\nlavfi.freezedetect.freeze_end: 5.033\nlavfi.freezedetect.freeze_start: 5.5\n",
        '{"t":1004.6,"kind":"key","x":0,"y":0}\n',
      );
      // Then
      expect(tag).toBe("Edit");
    }),
  );

  it.effect(
    "a right-click and Escape whose menu was never filmed make an edit",
    () =>
      Effect.gen(function* () {
        // Given: no seen change, a right-click and an Escape in the Action log
        // When
        const tag = yield* tagOf(
          stillProbe,
          '{"t":1001,"kind":"click","x":720,"y":450}\n{"t":1003,"kind":"key","x":0,"y":0}\n',
        );
        // Then
        expect(tag).toBe("Edit");
      }),
  );

  it.effect(
    "typing under 1 s that changed too little for the screen check makes an edit",
    () =>
      Effect.gen(function* () {
        // Given: no seen change, and two letters typed in 0.2 s
        // When
        const tag = yield* tagOf(
          stillProbe,
          '{"t":1005,"kind":"type","x":0,"y":0}\n{"t":1005.2,"kind":"typed","x":0,"y":0}\n',
        );
        // Then
        expect(tag).toBe("Edit");
      }),
  );

  it.effect("only typing that ended before the Recording changes nothing", () =>
    Effect.gen(function* () {
      // Given: no seen change, and typing that ended before the Recording
      // When
      const tag = yield* tagOf(
        stillProbe,
        '{"t":990,"kind":"type","x":0,"y":0}\n{"t":995,"kind":"typed","x":0,"y":0}\n',
      );
      // Then
      expect(tag).toBe("NothingChanged");
    }),
  );

  it.effect(
    "typing that began before the Recording and ended in it makes an edit",
    () =>
      Effect.gen(function* () {
        // Given: no seen change, and typing from 995 to 1002
        // When
        const tag = yield* tagOf(
          stillProbe,
          '{"t":995,"kind":"type","x":0,"y":0}\n{"t":1002,"kind":"typed","x":0,"y":0}\n',
        );
        // Then
        expect(tag).toBe("Edit");
      }),
  );

  it.effect(
    "only an unclosed typing line from before the Recording changes nothing",
    () =>
      Effect.gen(function* () {
        // Given: no seen change, and a type line from an earlier, failed type
        // When
        const tag = yield* tagOf(
          stillProbe,
          '{"t":990,"kind":"type","x":0,"y":0}\n',
        );
        // Then
        expect(tag).toBe("NothingChanged");
      }),
  );

  it.effect("only a Wait mark, with no change seen, makes an edit", () =>
    Effect.gen(function* () {
      // Given: no seen change, and one Wait mark inside the Recording
      // When
      const tag = yield* tagOf(
        stillProbe,
        '{"t":1004,"kind":"wait","x":0,"y":0,"reason":"Wait for the heading \\"Privacy\\""}\n',
      );
      // Then
      expect(tag).toBe("Edit");
    }),
  );

  // Each hold label and each hold length in frames of an edit script.
  const holdsOf = (script: string) => ({
    labels: [...script.matchAll(/:text=(.*?):expansion=none/g)].map(
      (match) => match[1],
    ),
    holds: [...script.matchAll(/loop=loop=(\d+)/g)].map((match) => match[1]),
  });
  const shortWait =
    '{"t":1001.25,"kind":"wait","x":0,"y":0,"reason":"page settles"}\n';
  const shortEdit = (check: string) =>
    Effect.map(
      editProof({
        probe: "Duration: 00:00:02.50\n",
        shortCheck: check,
        actionLog: shortWait,
        recording,
        os: "macos",
      }),
      (edit) =>
        edit._tag === "Edit"
          ? { warnings: edit.warnings, ...holdsOf(edit.script) }
          : edit,
    );

  it.effect("a still Recording under 3 s shows its Wait mark reason", () =>
    Effect.gen(function* () {
      // Given: a 2.5 s Recording the 3 s check finds no Still part in, the
      // short check finds still from 0 to the end, and one Wait mark
      // When
      const edit = yield* shortEdit(
        "Duration: 00:00:02.50\nlavfi.freezedetect.freeze_start: 0\n",
      );
      // Then
      expect(edit).toEqual({
        warnings: [],
        labels: ["» 3 s later · page settles"],
        holds: ["119"],
      });
    }),
  );

  it.effect("a Recording under 3 s that moved keeps the 3 s check", () =>
    Effect.gen(function* () {
      // Given: as above, but the short check finds a change in the first
      // 0.5 s
      // When
      const edit = yield* shortEdit(
        "Duration: 00:00:02.50\nlavfi.freezedetect.freeze_start: 0.5\n",
      );
      // Then
      expect(edit).toEqual({
        warnings: [
          'Wait mark "page settles" found no free Still part before the first Step mark',
        ],
        labels: [],
        holds: ["119"],
      });
    }),
  );

  it.effect("only a Step mark, with no change seen, makes an edit", () =>
    Effect.gen(function* () {
      // Given: no seen change, and one Step mark inside the Recording
      // When
      const tag = yield* tagOf(
        stillProbe,
        '{"t":1004,"kind":"mark","x":0,"y":0,"step":1}\n',
      );
      // Then
      expect(tag).toBe("Edit");
    }),
  );

  it.effect(
    "only a Step mark set before the Recording started changes nothing",
    () =>
      Effect.gen(function* () {
        // Given: the Step mark case, with the mark 5 s before the Recording
        // When
        const tag = yield* tagOf(
          stillProbe,
          '{"t":995,"kind":"mark","x":0,"y":0,"step":1}\n',
        );
        // Then
        expect(tag).toBe("NothingChanged");
      }),
  );

  it.effect(
    "only a Wait mark set after the Recording stopped changes nothing",
    () =>
      Effect.gen(function* () {
        // Given: the Wait mark case, with the mark 5 s after the Recording
        // When
        const tag = yield* tagOf(
          stillProbe,
          '{"t":1305,"kind":"wait","x":0,"y":0,"reason":"Wait for the heading \\"Privacy\\""}\n',
        );
        // Then
        expect(tag).toBe("NothingChanged");
      }),
  );
});
