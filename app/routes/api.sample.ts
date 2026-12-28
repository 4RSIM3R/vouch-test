import { readFile } from "node:fs/promises";
import path from "node:path";

import type { SampleFeedResponse } from "~/lib/handover/client";
import type { FrontDeskEvent, HandoverErrorResponse, Hotel } from "~/lib/handover/types";

const AVAILABLE_MORNINGS = [
  "2026-05-30",
  "2026-05-29",
  "2026-05-28",
  "2026-05-27",
  "2026-05-26",
];

function readData(file: string): Promise<string> {
  return readFile(path.resolve(process.cwd(), "data", file), "utf8");
}

export async function loader() {
  try {
    const [eventsJson, proseText] = await Promise.all([
      readData("events.json"),
      readData("night-logs.md"),
    ]);
    const { hotel, events } = JSON.parse(eventsJson) as {
      hotel: Hotel;
      events: FrontDeskEvent[];
    };
    return Response.json({
      hotel,
      events,
      proseText,
      defaultMorningDate: AVAILABLE_MORNINGS[0],
      availableMornings: AVAILABLE_MORNINGS,
    } satisfies SampleFeedResponse);
  } catch (error) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "sample_feed_failed",
        reason: error instanceof Error ? error.message : String(error),
      }),
    );
    return Response.json(
      {
        error: "Sample data could not be loaded",
        code: "SAMPLE_READ_FAILED",
      } satisfies HandoverErrorResponse,
      { status: 500 },
    );
  }
}
