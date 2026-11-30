// Day or night where the reader is, worked out from the device clock and time zone
// alone: no location permission and no network request. Loaded as a render-blocking
// classic script in <head> (the site's CSP forbids inline scripts) so the right theme
// is set before first paint. Tests import the same file for its side effect, so it
// has no import/export statements and keeps everything inside one function.
(function () {
  'use strict';
  const root = globalThis;
  // A second load (for example as a module import) must not forget what the first one decided.
  if (root.XerisThemeCore) return;

  const STORAGE_KEY = 'xeris:explorer:theme';
  const MODES = Object.freeze(['auto', 'light', 'dark']);
  const THEME_COLORS = Object.freeze({light: '#F5F7FC', dark: '#010414'});
  const HOUR = 3_600_000, DAY = 24 * HOUR, MAX_MS = 8_640_000_000_000_000;
  const DEGREE_MS = 240_000;            // the Earth turns one degree in four minutes
  const RAD = Math.PI / 180;
  const HORIZON = 90.833;               // sun's centre 0.833 degrees below the horizon: its upper edge touching, with refraction
  const CLOCK_DAY_START = 7, CLOCK_DAY_END = 19;

  // Every zone name a device may report -> its reference city, in tenths of a degree
  // (lat,lon), grouped by the part before the first "/". Generated, not hand-typed, from
  // tzdata 2026e: zone1970.tab and zone.tab (ISO-6709 coordinates, rounded), plus the
  // "L" link lines of tzdata.zi and the upstream links for EST5EDT-style names, so legacy
  // names (Asia/Calcutta, US/Eastern ...) carry their target's coordinates. Names with
  // no place (UTC, Etc/GMT+5) are absent on purpose: those readers get the offset rule.
  const ZONES =
    'Africa:Abidjan,53,-40;Accra,56,-2;Addis_Ababa,90,387;Algiers,368,31;Asmara,153,389;Asmera,153,389;Bamako,127,-80;Bangui,44,186;Banjul,135,-166;' +
    'Bissau,119,-156;Blantyre,-158,350;Brazzaville,-43,153;Bujumbura,-34,294;Cairo,301,313;Casablanca,337,-76;Ceuta,359,-53;Conakry,95,-137;Dakar,147,-174;' +
    'Dar_es_Salaam,-68,393;Djibouti,116,432;Douala,41,97;El_Aaiun,272,-132;Freetown,85,-132;Gaborone,-246,259;Harare,-178,311;Johannesburg,-262,280;' +
    'Juba,49,316;Kampala,3,324;Khartoum,156,325;Kigali,-19,301;Kinshasa,-43,153;Lagos,65,34;Libreville,4,95;Lome,61,12;Luanda,-88,132;Lubumbashi,-117,275;' +
    'Lusaka,-154,283;Malabo,38,88;Maputo,-260,326;Maseru,-295,275;Mbabane,-263,311;Mogadishu,21,454;Monrovia,63,-108;Nairobi,-13,368;Ndjamena,121,151;' +
    'Niamey,135,21;Nouakchott,181,-159;Ouagadougou,124,-15;Porto-Novo,65,26;Sao_Tome,3,67;Timbuktu,127,-80;Tripoli,329,132;Tunis,368,102;Windhoek,-226,171|' +
    'America:Adak,519,-1767;Anchorage,612,-1499;Anguilla,182,-631;Antigua,171,-618;Araguaina,-72,-482;Argentina/Buenos_Aires,-346,-584;' +
    'Argentina/Catamarca,-285,-658;Argentina/ComodRivadavia,-285,-658;Argentina/Cordoba,-314,-642;Argentina/Jujuy,-242,-653;Argentina/La_Rioja,-294,-668;' +
    'Argentina/Mendoza,-329,-688;Argentina/Rio_Gallegos,-516,-692;Argentina/Salta,-248,-654;Argentina/San_Juan,-315,-685;Argentina/San_Luis,-333,-663;' +
    'Argentina/Tucuman,-268,-652;Argentina/Ushuaia,-548,-683;Aruba,125,-700;Asuncion,-253,-577;Atikokan,488,-916;Atka,519,-1767;Bahia,-130,-385;' +
    'Bahia_Banderas,208,-1052;Barbados,131,-596;Belem,-14,-485;Belize,175,-882;Blanc-Sablon,514,-571;Boa_Vista,28,-607;Bogota,46,-741;Boise,436,-1162;' +
    'Buenos_Aires,-346,-584;Cambridge_Bay,691,-1051;Campo_Grande,-204,-546;Cancun,211,-868;Caracas,105,-669;Catamarca,-285,-658;Cayenne,49,-523;' +
    'Cayman,193,-814;Chicago,419,-876;Chihuahua,286,-1061;Ciudad_Juarez,317,-1065;Coral_Harbour,488,-916;Cordoba,-314,-642;Costa_Rica,99,-841;' +
    'Coyhaique,-456,-721;Creston,491,-1165;Cuiaba,-156,-561;Curacao,122,-690;Danmarkshavn,768,-187;Dawson,641,-1394;Dawson_Creek,558,-1202;Denver,397,-1050;' +
    'Detroit,423,-830;Dominica,153,-614;Edmonton,536,-1135;Eirunepe,-67,-699;El_Salvador,137,-892;Ensenada,325,-1170;Fort_Nelson,588,-1227;' +
    'Fort_Wayne,398,-862;Fortaleza,-37,-385;Glace_Bay,462,-599;Godthab,642,-517;Goose_Bay,533,-604;Grand_Turk,215,-711;Grenada,121,-617;Guadeloupe,162,-615;' +
    'Guatemala,146,-905;Guayaquil,-22,-798;Guyana,68,-582;Halifax,447,-636;Havana,231,-824;Hermosillo,291,-1110;Indiana/Indianapolis,398,-862;' +
    'Indiana/Knox,413,-866;Indiana/Marengo,384,-863;Indiana/Petersburg,385,-873;Indiana/Tell_City,380,-868;Indiana/Vevay,387,-851;' +
    'Indiana/Vincennes,387,-875;Indiana/Winamac,411,-866;Indianapolis,398,-862;Inuvik,683,-1337;Iqaluit,637,-685;Jamaica,180,-768;Jujuy,-242,-653;' +
    'Juneau,583,-1344;Kentucky/Louisville,383,-858;Kentucky/Monticello,368,-848;Knox_IN,413,-866;Kralendijk,122,-683;La_Paz,-165,-681;Lima,-120,-770;' +
    'Los_Angeles,341,-1182;Louisville,383,-858;Lower_Princes,181,-630;Maceio,-97,-357;Managua,122,-863;Manaus,-31,-600;Marigot,181,-631;Martinique,146,-611;' +
    'Matamoros,258,-975;Mazatlan,232,-1064;Mendoza,-329,-688;Menominee,451,-876;Merida,210,-896;Metlakatla,551,-1316;Mexico_City,194,-991;Miquelon,471,-563;' +
    'Moncton,461,-648;Monterrey,257,-1003;Montevideo,-349,-562;Montreal,437,-794;Montserrat,167,-622;Nassau,251,-773;New_York,407,-740;Nipigon,437,-794;' +
    'Nome,645,-1654;Noronha,-38,-324;North_Dakota/Beulah,473,-1018;North_Dakota/Center,471,-1013;North_Dakota/New_Salem,468,-1014;Nuuk,642,-517;' +
    'Ojinaga,296,-1044;Panama,90,-795;Pangnirtung,637,-685;Paramaribo,58,-552;Phoenix,334,-1121;Port-au-Prince,185,-723;Port_of_Spain,107,-615;' +
    'Porto_Acre,-100,-678;Porto_Velho,-88,-639;Puerto_Rico,185,-661;Punta_Arenas,-531,-709;Rainy_River,499,-971;Rankin_Inlet,628,-921;Recife,-80,-349;' +
    'Regina,504,-1046;Resolute,747,-948;Rio_Branco,-100,-678;Rosario,-314,-642;Santa_Isabel,325,-1170;Santarem,-24,-549;Santiago,-334,-707;' +
    'Santo_Domingo,185,-699;Sao_Paulo,-235,-466;Scoresbysund,705,-220;Shiprock,397,-1050;Sitka,572,-1353;St_Barthelemy,179,-628;St_Johns,476,-527;' +
    'St_Kitts,173,-627;St_Lucia,140,-610;St_Thomas,184,-649;St_Vincent,132,-612;Swift_Current,503,-1078;Tegucigalpa,141,-872;Thule,766,-688;' +
    'Thunder_Bay,437,-794;Tijuana,325,-1170;Toronto,437,-794;Tortola,185,-646;Vancouver,493,-1231;Virgin,184,-649;Whitehorse,607,-1350;Winnipeg,499,-971;' +
    'Yakutat,595,-1397;Yellowknife,536,-1135|' +
    'Antarctica:Casey,-663,1105;Davis,-686,780;DumontDUrville,-667,1400;Macquarie,-545,1590;Mawson,-676,629;McMurdo,-778,1666;Palmer,-648,-641;' +
    'Rothera,-676,-681;South_Pole,-778,1666;Syowa,-690,396;Troll,-720,25;Vostok,-784,1069|' +
    'Arctic:Longyearbyen,780,160|' +
    'Asia:Aden,128,452;Almaty,433,770;Amman,320,359;Anadyr,648,1775;Aqtau,445,503;Aqtobe,503,572;Ashgabat,380,584;Ashkhabad,380,584;Atyrau,471,519;' +
    'Baghdad,334,444;Bahrain,264,506;Baku,404,499;Bangkok,138,1005;Barnaul,534,838;Beirut,339,355;Bishkek,429,746;Brunei,49,1149;Calcutta,225,884;' +
    'Chita,521,1135;Choibalsan,479,1069;Chongqing,312,1215;Chungking,312,1215;Colombo,69,799;Dacca,237,904;Damascus,335,363;Dhaka,237,904;Dili,-85,1256;' +
    'Dubai,253,553;Dushanbe,386,688;Famagusta,351,340;Gaza,315,345;Harbin,312,1215;Hebron,315,351;Ho_Chi_Minh,108,1067;Hong_Kong,223,1142;Hovd,480,917;' +
    'Irkutsk,523,1043;Istanbul,410,290;Jakarta,-62,1068;Jayapura,-25,1407;Jerusalem,318,352;Kabul,345,692;Kamchatka,530,1587;Karachi,249,671;' +
    'Kashgar,438,876;Kathmandu,277,853;Katmandu,277,853;Khandyga,627,1356;Kolkata,225,884;Krasnoyarsk,560,928;Kuala_Lumpur,32,1017;Kuching,16,1103;' +
    'Kuwait,293,480;Macao,222,1135;Macau,222,1135;Magadan,596,1508;Makassar,-51,1194;Manila,146,1210;Muscat,236,586;Nicosia,352,334;Novokuznetsk,538,871;' +
    'Novosibirsk,550,829;Omsk,550,734;Oral,512,514;Phnom_Penh,116,1049;Pontianak,0,1093;Pyongyang,390,1258;Qatar,253,515;Qostanay,532,636;Qyzylorda,448,655;' +
    'Rangoon,168,962;Riyadh,246,467;Saigon,108,1067;Sakhalin,470,1427;Samarkand,397,668;Seoul,376,1270;Shanghai,312,1215;Singapore,13,1039;' +
    'Srednekolymsk,675,1537;Taipei,251,1215;Tashkent,413,693;Tbilisi,417,448;Tehran,357,514;Tel_Aviv,318,352;Thimbu,275,897;Thimphu,275,897;Tokyo,357,1397;' +
    'Tomsk,565,850;Ujung_Pandang,-51,1194;Ulaanbaatar,479,1069;Ulan_Bator,479,1069;Urumqi,438,876;Ust-Nera,646,1432;Vientiane,180,1026;Vladivostok,432,1319;' +
    'Yakutsk,620,1297;Yangon,168,962;Yekaterinburg,569,606;Yerevan,402,445|' +
    'Atlantic:Azores,377,-257;Bermuda,323,-648;Canary,281,-154;Cape_Verde,149,-235;Faeroe,620,-68;Faroe,620,-68;Jan_Mayen,599,108;Madeira,326,-169;' +
    'Reykjavik,642,-218;South_Georgia,-543,-365;St_Helena,-159,-57;Stanley,-517,-578|' +
    'Australia:ACT,-339,1512;Adelaide,-349,1386;Brisbane,-275,1530;Broken_Hill,-319,1415;Canberra,-339,1512;Currie,-429,1473;Darwin,-125,1308;' +
    'Eucla,-317,1289;Hobart,-429,1473;LHI,-315,1591;Lindeman,-203,1490;Lord_Howe,-315,1591;Melbourne,-378,1450;NSW,-339,1512;North,-125,1308;' +
    'Perth,-319,1159;Queensland,-275,1530;South,-349,1386;Sydney,-339,1512;Tasmania,-429,1473;Victoria,-378,1450;West,-319,1159;Yancowinna,-319,1415|' +
    'Brazil:Acre,-100,-678;DeNoronha,-38,-324;East,-235,-466;West,-31,-600|' +
    ':CET,508,43;CST6CDT,419,-876;Cuba,231,-824;EET,380,237;EST,90,-795;EST5EDT,407,-740;Egypt,301,313;Eire,533,-62;GB,515,-1;GB-Eire,515,-1;HST,213,-1579;' +
    'Hongkong,223,1142;Iceland,642,-218;Iran,357,514;Israel,318,352;Jamaica,180,-768;Japan,357,1397;Kwajalein,91,1673;Libya,329,132;MET,508,43;' +
    'MST,334,-1121;MST7MDT,397,-1050;NZ,-369,1748;NZ-CHAT,-439,-1765;Navajo,397,-1050;PRC,312,1215;PST8PDT,341,-1182;Poland,523,210;Portugal,387,-91;' +
    'ROC,251,1215;ROK,376,1270;Singapore,13,1039;Turkey,410,290;W-SU,558,376;WET,387,-91|' +
    'Canada:Atlantic,447,-636;Central,499,-971;Eastern,437,-794;Mountain,536,-1135;Newfoundland,476,-527;Pacific,493,-1231;Saskatchewan,504,-1046;' +
    'Yukon,607,-1350|' +
    'Chile:Continental,-334,-707;EasterIsland,-271,-1094|' +
    'Europe:Amsterdam,524,49;Andorra,425,15;Astrakhan,464,481;Athens,380,237;Belfast,515,-1;Belgrade,448,205;Berlin,525,134;Bratislava,482,171;' +
    'Brussels,508,43;Bucharest,444,261;Budapest,475,191;Busingen,477,87;Chisinau,470,288;Copenhagen,557,126;Dublin,533,-62;Gibraltar,361,-53;' +
    'Guernsey,495,-25;Helsinki,602,250;Isle_of_Man,542,-45;Istanbul,410,290;Jersey,492,-21;Kaliningrad,547,205;Kiev,504,305;Kirov,586,497;Kyiv,504,305;' +
    'Lisbon,387,-91;Ljubljana,461,145;London,515,-1;Luxembourg,496,62;Madrid,404,-37;Malta,359,145;Mariehamn,601,200;Minsk,539,276;Monaco,437,74;' +
    'Moscow,558,376;Nicosia,352,334;Oslo,599,108;Paris,489,23;Podgorica,424,193;Prague,501,144;Riga,570,241;Rome,419,125;Samara,532,502;San_Marino,439,125;' +
    'Sarajevo,439,184;Saratov,516,460;Simferopol,450,341;Skopje,420,214;Sofia,427,233;Stockholm,593,181;Tallinn,594,248;Tirane,413,198;Tiraspol,470,288;' +
    'Ulyanovsk,543,484;Uzhgorod,504,305;Vaduz,472,95;Vatican,419,125;Vienna,482,163;Vilnius,547,253;Volgograd,487,444;Warsaw,523,210;Zagreb,458,160;' +
    'Zaporozhye,504,305;Zurich,474,85|' +
    'Indian:Antananarivo,-189,475;Chagos,-73,724;Christmas,-104,1057;Cocos,-122,969;Comoro,-117,433;Kerguelen,-494,702;Mahe,-47,555;Maldives,42,735;' +
    'Mauritius,-202,575;Mayotte,-128,452;Reunion,-209,555|' +
    'Mexico:BajaNorte,325,-1170;BajaSur,232,-1064;General,194,-991|' +
    'Pacific:Apia,-138,-1717;Auckland,-369,1748;Bougainville,-62,1556;Chatham,-439,-1765;Chuuk,74,1518;Easter,-271,-1094;Efate,-177,1684;' +
    'Enderbury,-28,-1717;Fakaofo,-94,-1712;Fiji,-181,1784;Funafuti,-85,1792;Galapagos,-9,-896;Gambier,-231,-1349;Guadalcanal,-95,1602;Guam,135,1448;' +
    'Honolulu,213,-1579;Johnston,213,-1579;Kanton,-28,-1717;Kiritimati,19,-1573;Kosrae,53,1630;Kwajalein,91,1673;Majuro,72,1712;Marquesas,-90,-1395;' +
    'Midway,282,-1774;Nauru,-5,1669;Niue,-190,-1699;Norfolk,-290,1680;Noumea,-223,1665;Pago_Pago,-143,-1707;Palau,73,1345;Pitcairn,-251,-1301;' +
    'Pohnpei,70,1582;Ponape,70,1582;Port_Moresby,-95,1472;Rarotonga,-212,-1598;Saipan,152,1458;Samoa,-143,-1707;Tahiti,-175,-1496;Tarawa,14,1730;' +
    'Tongatapu,-211,-1752;Truk,74,1518;Wake,193,1666;Wallis,-133,-1762;Yap,74,1518|' +
    'US:Alaska,612,-1499;Aleutian,519,-1767;Arizona,334,-1121;Central,419,-876;East-Indiana,398,-862;Eastern,407,-740;Hawaii,213,-1579;' +
    'Indiana-Starke,413,-866;Michigan,423,-830;Mountain,397,-1050;Pacific,341,-1182;Samoa,-143,-1707';

  const finite = value => typeof value === 'number' && Number.isFinite(value);
  const instant = value => finite(value) && Math.abs(value) <= MAX_MS;

  let zoneIndex = null;
  /** Approximate coordinates of a zone's reference city, or null when the name is not a known place. */
  function zoneCoordinates(timeZone) {
    if (typeof timeZone !== 'string' || timeZone.length < 2 || timeZone.length > 64) return null;
    if (!zoneIndex) {
      zoneIndex = new Map();
      for (const group of ZONES.split('|')) {
        const cut = group.indexOf(':'), region = group.slice(0, cut);
        for (const entry of group.slice(cut + 1).split(';')) {
          const parts = entry.split(',');
          zoneIndex.set(((region ? region + '/' : '') + parts[0]).toLowerCase(), [Number(parts[1]) / 10, Number(parts[2]) / 10]);
        }
      }
    }
    // Zone names are case-insensitive.
    const found = zoneIndex.get(timeZone.toLowerCase());
    return found ? {lat: found[0], lon: found[1]} : null;
  }

  // Where the sun is at an instant: its declination and the equation of time (how far
  // sundial noon runs ahead of clock noon). NOAA solar calculator formulas, after
  // Meeus, "Astronomical Algorithms".
  function sunPosition(ms) {
    const t = (ms / DAY + 2440587.5 - 2451545) / 36525;   // Julian centuries since J2000
    const meanLongitude = (280.46646 + t * (36000.76983 + t * 0.0003032)) * RAD;
    const anomaly = (357.52911 + t * (35999.05029 - 0.0001537 * t)) * RAD;
    const eccentricity = 0.016708634 - t * (0.000042037 + 0.0000001267 * t);
    const centre = Math.sin(anomaly) * (1.914602 - t * (0.004817 + 0.000014 * t)) + Math.sin(2 * anomaly) * (0.019993 - 0.000101 * t)
      + Math.sin(3 * anomaly) * 0.000289;
    const node = (125.04 - 1934.136 * t) * RAD;
    const longitude = meanLongitude + (centre - 0.00569 - 0.00478 * Math.sin(node)) * RAD;
    const tilt = (23 + (26 + (21.448 - t * (46.815 + t * (0.00059 - t * 0.001813))) / 60) / 60 + 0.00256 * Math.cos(node)) * RAD;
    const y = Math.tan(tilt / 2) * Math.tan(tilt / 2);
    const equationMinutes = 4 / RAD * (y * Math.sin(2 * meanLongitude) - 2 * eccentricity * Math.sin(anomaly)
      + 4 * eccentricity * y * Math.sin(anomaly) * Math.cos(2 * meanLongitude) - 0.5 * y * y * Math.sin(4 * meanLongitude)
      - 1.25 * eccentricity * eccentricity * Math.sin(2 * anomaly));
    return {declination: Math.asin(Math.sin(tilt) * Math.sin(longitude)), equationMs: equationMinutes * 60_000};
  }
  // Cosine of the angle the Earth turns between solar noon and the sun meeting the
  // horizon. Above 1 the sun never comes up that day; below -1 it never goes down.
  const horizonCosine = (lat, declination) =>
    (Math.cos(HORIZON * RAD) - Math.sin(lat * RAD) * Math.sin(declination)) / (Math.cos(lat * RAD) * Math.cos(declination));

  /**
   * Sunrise and sunset of the solar day (local midnight to midnight by the sun) that
   * contains dateMs at this longitude. polar is 'day' or 'night' when the sun does not
   * cross the horizon that day; the times are then null. Never throws.
   */
  function sunTimes(dateMs, lat, lon) {
    const none = polar => ({sunriseMs: null, sunsetMs: null, polar});
    if (!instant(dateMs) || !finite(lat) || !finite(lon) || Math.abs(lat) > 90) return none(null);
    const east = ((lon + 180) % 360 + 360) % 360 - 180;
    const meanNoon = Math.floor((dateMs + east * DEGREE_MS) / DAY) * DAY + DAY / 2 - east * DEGREE_MS;
    const noon = sunPosition(meanNoon), cosine = horizonCosine(lat, noon.declination);
    if (!(cosine >= -1 && cosine <= 1)) return none(cosine > 1 ? 'night' : cosine < -1 ? 'day' : null);
    const crossing = side => {
      let ms = meanNoon - noon.equationMs + side * Math.acos(cosine) / RAD * DEGREE_MS;
      // The sun moves during the day. Two more passes use its position at the crossing
      // itself instead of at noon, which is what keeps high latitudes within a minute.
      for (let pass = 0; pass < 2; pass++) {
        const then = sunPosition(ms), refined = horizonCosine(lat, then.declination);
        if (!(refined >= -1 && refined <= 1)) break;
        ms = meanNoon - then.equationMs + side * Math.acos(refined) / RAD * DEGREE_MS;
      }
      return Math.round(ms);
    };
    return {sunriseMs: crossing(-1), sunsetMs: crossing(1), polar: null};
  }

  // Real UTC offsets run from -12:00 to +14:00; anything else is not an offset.
  const usableOffset = value => finite(value) && Math.abs(value) <= 14 * 60 ? value : null;
  function deviceOffset(ms) {
    try { const minutes = -new Date(ms).getTimezoneOffset(); return finite(minutes) ? minutes : 0; } catch (error) { return 0; }
  }
  /** The next instant, strictly after now, at which a clock on this offset reads hour:00. */
  function nextClock(now, offsetMinutes, hour) {
    const shift = offsetMinutes * 60_000, at = Math.floor((now + shift) / DAY) * DAY - shift + hour * HOUR;
    return at > now ? at : at + DAY;
  }
  // The plain rule for when the sun is no guide: light from 07:00 to 19:00 on the reader's clock.
  function clockSchedule(now, offsetMinutes) {
    const sunrise = nextClock(now, offsetMinutes, CLOCK_DAY_START), sunset = nextClock(now, offsetMinutes, CLOCK_DAY_END);
    const isDay = sunset < sunrise, start = nextClock(now, offsetMinutes, 0) - DAY;
    return {isDay, sunriseMs: start + CLOCK_DAY_START * HOUR, sunsetMs: start + CLOCK_DAY_END * HOUR, nextChangeMs: isDay ? sunset : sunrise, source: 'clock'};
  }
  // Day or night by the sun at a place, and the next sunrise or sunset after now.
  function sunSchedule(now, lat, lon, offsetMinutes, source) {
    const today = sunTimes(now, lat, lon);
    if (today.sunriseMs === null) return null;
    const isDay = now >= today.sunriseMs && now < today.sunsetMs;
    // After today's sunset the next change is tomorrow's sunrise, whichever side of midnight it is.
    let nextChangeMs = now < today.sunriseMs ? today.sunriseMs : isDay ? today.sunsetMs : sunTimes(now + DAY, lat, lon).sunriseMs;
    // No sunrise tomorrow means a polar season starts then and the clock rule takes over.
    // The answer says 'clock', so that nobody calls its 07:00 a sunrise.
    const byClock = nextChangeMs === null || nextChangeMs <= now;
    if (byClock) nextChangeMs = nextClock(now, offsetMinutes, CLOCK_DAY_START);
    return {isDay, sunriseMs: today.sunriseMs, sunsetMs: today.sunsetMs, nextChangeMs, source: byClock ? 'clock' : source};
  }

  /**
   * Is it day for this reader, and when does that next change?
   * source 'zone': sunrise/sunset at the time zone's reference city.
   * source 'offset': zone unknown, so the sun over the equator at the longitude the UTC
   *   offset implies (roughly 06:00-18:00 local).
   * source 'clock': 07:00-19:00 local, when there is no usable offset or the sun does
   *   not rise or set that day (polar summer and winter). Also the evening before such a
   *   season starts: it is dark by the sun, and the next change is the clock's 07:00.
   * nextChangeMs is always after nowMs. Never throws.
   */
  function daylight(nowMs, env) {
    const now = instant(nowMs) ? nowMs : Date.now();
    const offset = usableOffset(env && env.offsetMinutes), clockOffset = offset === null ? deviceOffset(now) : offset;
    const place = zoneCoordinates(env && env.timeZone);
    const bySun = place ? sunSchedule(now, place.lat, place.lon, clockOffset, 'zone')
      : offset !== null ? sunSchedule(now, 0, offset / 4, clockOffset, 'offset') : null;
    return bySun || clockSchedule(now, clockOffset);
  }

  const validMode = mode => MODES.indexOf(mode) >= 0;
  /** The reader's saved choice. Anything unexpected, or storage that throws, means 'auto'. */
  function readMode(storage) {
    try { const saved = storage.getItem(STORAGE_KEY); return validMode(saved) ? saved : 'auto'; } catch (error) { return 'auto'; }
  }
  /** Saves the choice. False when the mode is not one of ours or storage refused it. */
  function writeMode(storage, mode) {
    if (!validMode(mode)) return false;
    try { storage.setItem(STORAGE_KEY, mode); return true; } catch (error) { return false; }
  }
  /** ?theme=light|dark|auto in a URL query, or null. Used for one page view; never saved. */
  function queryMode(search) {
    if (typeof search !== 'string' || search.length > 4096) return null;
    try {
      const value = new URLSearchParams(search).get('theme'), mode = value === null ? '' : value.toLowerCase();
      return validMode(mode) ? mode : null;
    } catch (error) { return null; }
  }

  /** What to show now: the reader's fixed choice, or light by day and dark by night. */
  function resolve(mode, nowMs, env) {
    const chosen = validMode(mode) ? mode : 'auto', sky = daylight(nowMs, env);
    return {theme: chosen === 'auto' ? (sky.isDay ? 'light' : 'dark') : chosen, mode: chosen, isDay: sky.isDay,
      sunriseMs: sky.sunriseMs, sunsetMs: sky.sunsetMs, nextChangeMs: sky.nextChangeMs, source: sky.source};
  }

  /** Puts the theme on <html> and matches the browser's own chrome to it. */
  function apply(document, theme) {
    if (theme !== 'light' && theme !== 'dark') return false;
    try { document.documentElement.dataset.theme = theme; } catch (error) { return false; }
    try {
      let meta = document.querySelector('meta[name="theme-color"]');
      if (!meta) { meta = document.createElement('meta'); meta.name = 'theme-color'; document.head.appendChild(meta); }
      meta.content = THEME_COLORS[theme];
    } catch (error) { /* the page colours are right; only the browser's toolbar tint is missing */ }
    return true;
  }

  let pageOverride = null;
  /**
   * Decides and applies the theme at once, before first paint. Storage, the address
   * bar and Intl can each be blocked or missing, so each is read on its own and any
   * failure falls back to the next best answer. Returns what was applied, or null
   * when there is no page.
   */
  function boot(env) {
    const given = env && typeof env === 'object' ? env : {};
    const read = (name, fallback) => { if (name in given) return given[name]; try { return fallback(); } catch (error) { return undefined; } };
    const document = read('document', () => root.document);
    if (!document || !document.documentElement) return null;
    const location = read('location', () => root.location), storage = read('storage', () => root.localStorage);
    const now = read('nowMs', () => Date.now());
    let search = null;
    try { search = location.search; } catch (error) { /* no readable address */ }
    const override = queryMode(search);
    const result = resolve(override || readMode(storage), now, {
      timeZone: read('timeZone', () => Intl.DateTimeFormat().resolvedOptions().timeZone),
      offsetMinutes: read('offsetMinutes', () => -new Date(now).getTimezoneOffset()),
    });
    apply(document, result.theme);
    pageOverride = {document, mode: override};
    return result;
  }
  /** The ?theme= choice boot() honoured for this document, even if the address has since changed. */
  const bootOverride = document => pageOverride && pageOverride.document === document ? pageOverride.mode : null;

  root.XerisThemeCore = Object.freeze({STORAGE_KEY, MODES, THEME_COLORS, zoneCoordinates, sunTimes, daylight, readMode, writeMode, queryMode,
    resolve, apply, boot, bootOverride});
  if (root.document) boot();
})();
