/**
 * Every number in Help that the code also holds. The code is what counts: tests/help.test.ts
 * reads each one there, and fails when they differ.
 */
export const FACTS = {
  listSize: 100,
  strongest: 20,
  trendDays: 200,
  maxSpreadPct: 1,
  patienceHours: 2,
  priceRoomPct: 1,
  nearTargetPct: 5,
  cashBufferPct: 1,
  staleOrderMinutes: 8,
  maxTries: 5,
  ordersPerCheck: 40,
  buysPerDay: 250,
  positionRoomPct: 5,
  oldestPriceMinutes: 60,
  tradeFromHour: 10,
  planAnywayHour: 12,
  stopBeforeCloseMinutes: 15,
  monthlyCapUsd: 10,
  claudeModel: "claude-opus-5-5",
  newsModel: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  failingMinutes: 10,
  silentMinutes: 20,
  idleHours: 12,
  sessionDays: 7,
  signInsPerMinute: 10,
  newsKeptDays: 400,
  listRetryMinutes: 30,
} as const;
