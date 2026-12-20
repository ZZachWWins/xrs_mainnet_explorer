// One settled XRS checkpoint supplies both the time boundary and the conversion
// price. Main-pool swaps contribute only their xUSDC leg. Launchpad trades
// contribute their XRS leg once, at the venue where the trade actually ran.
import {CHAIN_ID, POOL_ID} from './market-samples.mjs';
import {readVolume} from './market-volume.mjs';

const MIN = 60000;
const uint = n => Number.isSafeInteger(n) && n >= 0;
const check = ok => { if (!ok) throw Error('Ecosystem volume not synchronized'); };
const amount = value => {
  check(typeof value === 'string' && /^(0|[1-9][0-9]{0,39})$/.test(value));
  return BigInt(value);
};
const blank = () => ({base:0n, curve:0n, pool:0n, trades:0});
function add(to, row, backwards = false) {
  for (const key of ['base','curve','pool','trades']) {
    to[key] = backwards ? to[key] - row[key] : to[key] + row[key];
    check(to[key] >= 0);
  }
  check(uint(to.trades));
}

// The last partial minute is excluded even for the cumulative figure. This is
// important if a busy graduated coin has newer swaps than the main XRS pool.
export function ecosystemVolume(volume, feed, now = Date.now()) {
  const {through, all:main, minutes} = readVolume(volume);
  const end = Math.floor(through.ms/MIN);
  check(uint(now) && through.ms <= now + 5000 && now - through.ms < 60*MIN);
  check(feed?.chain_id === CHAIN_ID && uint(feed.coins) && feed.coins <= 16384 &&
    uint(feed.final_slot) && through.slot <= feed.final_slot && uint(feed.as_of_ms) &&
    feed.as_of_ms >= through.ms && now - feed.as_of_ms <= 3*MIN && feed.as_of_ms <= now+5000);
  const latest = Math.floor(feed.as_of_ms/MIN);
  check(uint(feed.first_minute) && feed.first_minute <= end-1440 &&
    feed.first_minute >= latest-1500 && Array.isArray(feed.minutes) && feed.minutes.length <= 1501);
  const all = {base:amount(main.xusdc_raw), curve:amount(feed.all.curve_xrs_raw),
    pool:amount(feed.all.pool_xrs_raw), trades:main.trades+feed.all.trades};
  check(uint(feed.all.trades) && uint(all.trades) && (feed.coins || !feed.all.trades) &&
    (!feed.all.trades ? all.curve+all.pool === 0n : all.curve+all.pool > 0n));
  const intervals = [['1h',60,5],['6h',360,15],['24h',1440,60]].map(([key,width,step])=>
    ({key,width,step,total:blank(),bars:Array.from({length:width/step},blank)}));
  const collect = (minute, row) => {
    if (minute >= end) return add(all,row,true);
    for (const {width,step,total,bars} of intervals) {
      const offset = minute - (end-width);
      if (offset < 0) continue;
      add(total,row);
      add(bars[Math.floor(offset/step)],row);
    }
  };
  for (const [minute, row] of minutes)
    collect(minute,{...blank(),base:amount(row.xusdc_raw),trades:row.trades});
  let prev = feed.first_minute - 1;
  const seen = blank();
  for (const point of feed.minutes) {
    check(Array.isArray(point) && point.length === 4);
    const [minute, curve, pool, trades] = point;
    check(uint(minute) && minute > prev && minute <= latest && uint(trades) && trades > 0);
    const row = {base:0n,curve:amount(curve),pool:amount(pool),trades};
    check(row.curve+row.pool > 0n);
    prev = minute;
    add(seen,row);
    collect(minute,row);
  }
  check(seen.trades <= feed.all.trades && seen.pool <= amount(feed.all.pool_xrs_raw) &&
    seen.curve <= amount(feed.all.curve_xrs_raw));
  if (seen.trades === feed.all.trades)
    check(seen.pool === amount(feed.all.pool_xrs_raw) && seen.curve === amount(feed.all.curve_xrs_raw));
  const numerator = BigInt(through.reserve_b), denominator = BigInt(through.reserve_a);
  const price = xrs => (xrs * numerator + denominator / 2n) / denominator;
  const usd = row => row.base + price(row.curve) + price(row.pool);
  const expose = row => ({total:String(usd(row)), xrs:String(row.base), curve:String(price(row.curve)),
    graduated:String(price(row.pool)), trades:row.trades});
  const periods = {all:expose(all)};
  for (const {key,total,bars} of intervals) {
    for (const k of Object.keys(all)) check(total[k] <= all[k]);
    periods[key] = {...expose(total),bars:bars.map(row=>String(usd(row)))};
  }
  return {chain_id:CHAIN_ID,pool_id:POOL_ID,slot:through.slot,as_of_ms:through.ms,end_ms:end*MIN,
    coins:feed.coins, periods};
}
