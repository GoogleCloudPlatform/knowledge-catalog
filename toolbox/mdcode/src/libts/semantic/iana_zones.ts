// Exact case-sensitive IANA tzdata time zone names (matching GoogleSQL
// FindTimeZoneByName / absl::LoadTimeZone) and [0001-01-01, 9999-12-31]
// boundary UTC offsets for Spanner TIMESTAMP validation across Node and Bun.

const IANA_ZONE_GROUPS: Readonly<Record<string, string>> = {
  "": "CET CST6CDT Cuba EET EST EST5EDT Egypt Eire GB GB-Eire GMT GMT+0 GMT-0 GMT0 Greenwich HST Hongkong Iceland Iran Israel Jamaica Japan Kwajalein Libya MET MST MST7MDT NZ NZ-CHAT Navajo PRC PST8PDT Poland Portugal ROC ROK Singapore Turkey UCT UTC Universal W-SU WET Zulu",
  "Africa": "Abidjan Accra Addis_Ababa Algiers Asmara Asmera Bamako Bangui Banjul Bissau Blantyre Brazzaville Bujumbura Cairo Casablanca Ceuta Conakry Dakar Dar_es_Salaam Djibouti Douala El_Aaiun Freetown Gaborone Harare Johannesburg Juba Kampala Khartoum Kigali Kinshasa Lagos Libreville Lome Luanda Lubumbashi Lusaka Malabo Maputo Maseru Mbabane Mogadishu Monrovia Nairobi Ndjamena Niamey Nouakchott Ouagadougou Porto-Novo Sao_Tome Timbuktu Tripoli Tunis Windhoek",
  "America": "Adak Anchorage Anguilla Antigua Araguaina Argentina/Buenos_Aires Argentina/Catamarca Argentina/ComodRivadavia Argentina/Cordoba Argentina/Jujuy Argentina/La_Rioja Argentina/Mendoza Argentina/Rio_Gallegos Argentina/Salta Argentina/San_Juan Argentina/San_Luis Argentina/Tucuman Argentina/Ushuaia Aruba Asuncion Atikokan Atka Bahia Bahia_Banderas Barbados Belem Belize Blanc-Sablon Boa_Vista Bogota Boise Buenos_Aires Cambridge_Bay Campo_Grande Cancun Caracas Catamarca Cayenne Cayman Chicago Chihuahua Ciudad_Juarez Coral_Harbour Cordoba Costa_Rica Coyhaique Creston Cuiaba Curacao Danmarkshavn Dawson Dawson_Creek Denver Detroit Dominica Edmonton Eirunepe El_Salvador Ensenada Fort_Nelson Fort_Wayne Fortaleza Glace_Bay Godthab Goose_Bay Grand_Turk Grenada Guadeloupe Guatemala Guayaquil Guyana Halifax Havana Hermosillo Indiana/Indianapolis Indiana/Knox Indiana/Marengo Indiana/Petersburg Indiana/Tell_City Indiana/Vevay Indiana/Vincennes Indiana/Winamac Indianapolis Inuvik Iqaluit Jamaica Jujuy Juneau Kentucky/Louisville Kentucky/Monticello Knox_IN Kralendijk La_Paz Lima Los_Angeles Louisville Lower_Princes Maceio Managua Manaus Marigot Martinique Matamoros Mazatlan Mendoza Menominee Merida Metlakatla Mexico_City Miquelon Moncton Monterrey Montevideo Montreal Montserrat Nassau New_York Nipigon Nome Noronha North_Dakota/Beulah North_Dakota/Center North_Dakota/New_Salem Nuuk Ojinaga Panama Pangnirtung Paramaribo Phoenix Port-au-Prince Port_of_Spain Porto_Acre Porto_Velho Puerto_Rico Punta_Arenas Rainy_River Rankin_Inlet Recife Regina Resolute Rio_Branco Rosario Santa_Isabel Santarem Santiago Santo_Domingo Sao_Paulo Scoresbysund Shiprock Sitka St_Barthelemy St_Johns St_Kitts St_Lucia St_Thomas St_Vincent Swift_Current Tegucigalpa Thule Thunder_Bay Tijuana Toronto Tortola Vancouver Virgin Whitehorse Winnipeg Yakutat Yellowknife",
  "Antarctica": "Casey Davis DumontDUrville Macquarie Mawson McMurdo Palmer Rothera South_Pole Syowa Troll Vostok",
  "Arctic": "Longyearbyen",
  "Asia": "Aden Almaty Amman Anadyr Aqtau Aqtobe Ashgabat Ashkhabad Atyrau Baghdad Bahrain Baku Bangkok Barnaul Beirut Bishkek Brunei Calcutta Chita Choibalsan Chongqing Chungking Colombo Dacca Damascus Dhaka Dili Dubai Dushanbe Famagusta Gaza Harbin Hebron Ho_Chi_Minh Hong_Kong Hovd Irkutsk Istanbul Jakarta Jayapura Jerusalem Kabul Kamchatka Karachi Kashgar Kathmandu Katmandu Khandyga Kolkata Krasnoyarsk Kuala_Lumpur Kuching Kuwait Macao Macau Magadan Makassar Manila Muscat Nicosia Novokuznetsk Novosibirsk Omsk Oral Phnom_Penh Pontianak Pyongyang Qatar Qostanay Qyzylorda Rangoon Riyadh Saigon Sakhalin Samarkand Seoul Shanghai Singapore Srednekolymsk Taipei Tashkent Tbilisi Tehran Tel_Aviv Thimbu Thimphu Tokyo Tomsk Ujung_Pandang Ulaanbaatar Ulan_Bator Urumqi Ust-Nera Vientiane Vladivostok Yakutsk Yangon Yekaterinburg Yerevan",
  "Atlantic": "Azores Bermuda Canary Cape_Verde Faeroe Faroe Jan_Mayen Madeira Reykjavik South_Georgia St_Helena Stanley",
  "Australia": "ACT Adelaide Brisbane Broken_Hill Canberra Currie Darwin Eucla Hobart LHI Lindeman Lord_Howe Melbourne NSW North Perth Queensland South Sydney Tasmania Victoria West Yancowinna",
  "Brazil": "Acre DeNoronha East West",
  "Canada": "Atlantic Central Eastern Mountain Newfoundland Pacific Saskatchewan Yukon",
  "Chile": "Continental EasterIsland",
  "Etc": "GMT GMT+0 GMT+1 GMT+10 GMT+11 GMT+12 GMT+2 GMT+3 GMT+4 GMT+5 GMT+6 GMT+7 GMT+8 GMT+9 GMT-0 GMT-1 GMT-10 GMT-11 GMT-12 GMT-13 GMT-14 GMT-2 GMT-3 GMT-4 GMT-5 GMT-6 GMT-7 GMT-8 GMT-9 GMT0 Greenwich UCT UTC Universal Zulu",
  "Europe": "Amsterdam Andorra Astrakhan Athens Belfast Belgrade Berlin Bratislava Brussels Bucharest Budapest Busingen Chisinau Copenhagen Dublin Gibraltar Guernsey Helsinki Isle_of_Man Istanbul Jersey Kaliningrad Kiev Kirov Kyiv Lisbon Ljubljana London Luxembourg Madrid Malta Mariehamn Minsk Monaco Moscow Nicosia Oslo Paris Podgorica Prague Riga Rome Samara San_Marino Sarajevo Saratov Simferopol Skopje Sofia Stockholm Tallinn Tirane Tiraspol Ulyanovsk Uzhgorod Vaduz Vatican Vienna Vilnius Volgograd Warsaw Zagreb Zaporozhye Zurich",
  "Indian": "Antananarivo Chagos Christmas Cocos Comoro Kerguelen Mahe Maldives Mauritius Mayotte Reunion",
  "Mexico": "BajaNorte BajaSur General",
  "Pacific": "Apia Auckland Bougainville Chatham Chuuk Easter Efate Enderbury Fakaofo Fiji Funafuti Galapagos Gambier Guadalcanal Guam Honolulu Johnston Kanton Kiritimati Kosrae Kwajalein Majuro Marquesas Midway Nauru Niue Norfolk Noumea Pago_Pago Palau Pitcairn Pohnpei Ponape Port_Moresby Rarotonga Saipan Samoa Tahiti Tarawa Tongatapu Truk Wake Wallis Yap",
  "US": "Alaska Aleutian Arizona Central East-Indiana Eastern Hawaii Indiana-Starke Michigan Mountain Pacific Samoa",
};

const IANA_ZONES: ReadonlySet<string> = new Set(
    Object.entries(IANA_ZONE_GROUPS).flatMap(([prefix, names]) =>
        names.split(' ').map(name => prefix ? `${prefix}/${name}` : name)));

// Zones omitted from Bun's ICU build whose boundary offsets are fixed or
// resolve through their IANA Link targets.
const BOUNDARY_FALLBACK_OFFSETS: Readonly<Record<string, readonly [number, number]>> = {
  EST5EDT: [-5 * 3600, -5 * 3600],
  CST6CDT: [-6 * 3600, -6 * 3600],
  MST7MDT: [-7 * 3600, -7 * 3600],
  PST8PDT: [-8 * 3600, -8 * 3600],
  'America/Coyhaique': [-(4 * 3600 + 48 * 60 + 16), -3 * 3600],
};
const ICU_LINK_FALLBACKS: Readonly<Record<string, readonly string[]>> = {
  CET: ['CET', 'Europe/Brussels'],
  EET: ['EET', 'Europe/Athens'],
  MET: ['MET', 'Europe/Brussels'],
  WET: ['WET', 'Europe/Lisbon'],
  'Europe/Kyiv': ['Europe/Kyiv', 'Europe/Kiev'],
  'Europe/Kiev': ['Europe/Kiev', 'Europe/Kyiv'],
};
const BOUNDARY_MIN_DATE = new Date('0001-01-01T00:00:00Z');
const BOUNDARY_MAX_DATE = new Date('9999-12-31T23:59:59Z');
const IANA_BOUNDARY_CACHE = new Map<string, readonly [number, number]>();

// Parses Intl.DateTimeFormat longOffset text (GMT, GMT+HH:MM, or
// GMT-HH:MM:SS) into signed seconds.
function parseGmtOffsetSeconds(label: string): number|undefined {
  if (label === 'GMT') return 0;
  const m = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(label);
  if (!m) return undefined;
  const secs = Number(m[2]) * 3600 + Number(m[3]) * 60 + (m[4] ? Number(m[4]) : 0);
  return m[1] === '-' ? -secs : secs;
}

/**
 * Resolves a case-sensitive IANA time zone name to its [0001-01-01, 9999-12-31]
 * UTC offsets in seconds, or null when `zone` is not a valid IANA time zone.
 */
export function ianaBoundaryOffsets(zone: string): readonly [number, number]|null {
  if (!IANA_ZONES.has(zone)) return null;
  const cached = IANA_BOUNDARY_CACHE.get(zone);
  if (cached) return cached;
  if (zone in BOUNDARY_FALLBACK_OFFSETS) {
    IANA_BOUNDARY_CACHE.set(zone, BOUNDARY_FALLBACK_OFFSETS[zone]);
    return BOUNDARY_FALLBACK_OFFSETS[zone];
  }
  for (const candidate of ICU_LINK_FALLBACKS[zone] ?? [zone]) {
    try {
      const fmt = new Intl.DateTimeFormat('en-US', {timeZone: candidate, timeZoneName: 'longOffset'});
      const o0 = fmt.formatToParts(BOUNDARY_MIN_DATE).find(p => p.type === 'timeZoneName')?.value;
      const o9 = fmt.formatToParts(BOUNDARY_MAX_DATE).find(p => p.type === 'timeZoneName')?.value;
      const s0 = o0 ? parseGmtOffsetSeconds(o0) : undefined;
      const s9 = o9 ? parseGmtOffsetSeconds(o9) : undefined;
      if (s0 !== undefined && s9 !== undefined) {
        const pair: readonly [number, number] = [s0, s9];
        IANA_BOUNDARY_CACHE.set(zone, pair);
        return pair;
      }
    } catch {}
  }
  return null;
}
