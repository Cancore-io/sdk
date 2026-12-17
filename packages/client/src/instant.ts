/** An epoch-ms instant as ISO text; a Daml int64 timestamp can lie beyond the ±8.64e15 ms a Date holds, and is then named by its number. */
export const isoOf = (ms: number): string => (Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : `${ms} ms since the epoch`);
