// Copyright © 2026 Xeris Technologies, LLC
// The stored copy stands in while the archive is away. Older than this it is no answer: lists would
// end weeks ago with nothing on the page to say how long.
export const STORED_MAX_AGE_MS=24*60*60*1000;

/**
 * When the newest block of a stored copy was made, read from the same integrity-checked immutable
 * generation as the answer. Null when the copy is older than a day or cannot say.
 */
export async function storedTipTime(adapter,{generation,coverage},now){
  const slot=coverage.tip.slot;
  const shard=await adapter.readJSON(`blocks/${Math.floor(slot/1000)}.json`,{generation});
  const value=shard?.data?.[String(slot)]?.poh_timestamp;
  return Number.isSafeInteger(value)&&value>0&&value<=now&&now-value<=STORED_MAX_AGE_MS?value:null;
}
