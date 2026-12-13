// red-swarm scheduler: concurrency 5, 10 dalga, sabit worker ID.
// Wave plani: 01-05, 06-10, 11-15, 16-20, 21-25, 26-30, 31-35, 36-40, 41-45, 46-49 + dogrulama.

export const CONCURRENCY = 5;

export const WAVES: string[][] = [
  ["Agent 01", "Agent 02", "Agent 03", "Agent 04", "Agent 05"],
  ["Agent 06", "Agent 07", "Agent 08", "Agent 09", "Agent 10"],
  ["Agent 11", "Agent 12", "Agent 13", "Agent 14", "Agent 15"],
  ["Agent 16", "Agent 17", "Agent 18", "Agent 19", "Agent 20"],
  ["Agent 21", "Agent 22", "Agent 23", "Agent 24", "Agent 25"],
  ["Agent 26", "Agent 27", "Agent 28", "Agent 29", "Agent 30"],
  ["Agent 31", "Agent 32", "Agent 33", "Agent 34", "Agent 35"],
  ["Agent 36", "Agent 37", "Agent 38", "Agent 39", "Agent 40"],
  ["Agent 41", "Agent 42", "Agent 43", "Agent 44", "Agent 45"],
  ["Agent 46", "Agent 47", "Agent 48", "Agent 49"],
];

// Routing: Director her dalga sonrasi sonuclara gore sonraki dalganin
// brief alanini gunceller. Worker ID gorevle birlikte sabit kalir.
export function waveOf(workerId: string): number {
  const i = WAVES.findIndex((w) => w.includes(workerId));
  return i === -1 ? 0 : i + 1;
}
