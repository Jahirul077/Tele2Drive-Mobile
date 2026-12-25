// Country calling codes + automatic region detection from device timezone/locale.
export const COUNTRY_CODES = [
  { code: 'BD', dial: '+880', label: '🇧🇩 BD +880' },
  { code: 'IN', dial: '+91', label: '🇮🇳 IN +91' },
  { code: 'PK', dial: '+92', label: '🇵🇰 PK +92' },
  { code: 'NP', dial: '+977', label: '🇳🇵 NP +977' },
  { code: 'LK', dial: '+94', label: '🇱🇰 LK +94' },
  { code: 'US', dial: '+1', label: '🇺🇸 US +1' },
  { code: 'CA', dial: '+1', label: '🇨🇦 CA +1' },
  { code: 'GB', dial: '+44', label: '🇬🇧 GB +44' },
  { code: 'SA', dial: '+966', label: '🇸🇦 SA +966' },
  { code: 'AE', dial: '+971', label: '🇦🇪 AE +971' },
  { code: 'QA', dial: '+974', label: '🇶🇦 QA +974' },
  { code: 'KW', dial: '+965', label: '🇰🇼 KW +965' },
  { code: 'OM', dial: '+968', label: '🇴🇲 OM +968' },
  { code: 'MY', dial: '+60', label: '🇲🇾 MY +60' },
  { code: 'SG', dial: '+65', label: '🇸🇬 SG +65' },
  { code: 'ID', dial: '+62', label: '🇮🇩 ID +62' },
  { code: 'TH', dial: '+66', label: '🇹🇭 TH +66' },
  { code: 'PH', dial: '+63', label: '🇵🇭 PH +63' },
  { code: 'AU', dial: '+61', label: '🇦🇺 AU +61' },
  { code: 'DE', dial: '+49', label: '🇩🇪 DE +49' },
  { code: 'FR', dial: '+33', label: '🇫🇷 FR +33' },
  { code: 'IT', dial: '+39', label: '🇮🇹 IT +39' },
  { code: 'ES', dial: '+34', label: '🇪🇸 ES +34' },
  { code: 'TR', dial: '+90', label: '🇹🇷 TR +90' },
  { code: 'EG', dial: '+20', label: '🇪🇬 EG +20' },
  { code: 'NG', dial: '+234', label: '🇳🇬 NG +234' },
  { code: 'BR', dial: '+55', label: '🇧🇷 BR +55' },
  { code: 'JP', dial: '+81', label: '🇯🇵 JP +81' },
  { code: 'KR', dial: '+82', label: '🇰🇷 KR +82' },
  { code: 'CN', dial: '+86', label: '🇨🇳 CN +86' },
  { code: 'RU', dial: '+7', label: '🇷🇺 RU +7' },
];

const TZ_TO_COUNTRY = {
  'Asia/Dhaka': 'BD',
  'Asia/Kolkata': 'IN',
  'Asia/Calcutta': 'IN',
  'Asia/Karachi': 'PK',
  'Asia/Kathmandu': 'NP',
  'Asia/Colombo': 'LK',
  'Asia/Riyadh': 'SA',
  'Asia/Dubai': 'AE',
  'Asia/Qatar': 'QA',
  'Asia/Kuwait': 'KW',
  'Asia/Muscat': 'OM',
  'Asia/Kuala_Lumpur': 'MY',
  'Asia/Singapore': 'SG',
  'Asia/Jakarta': 'ID',
  'Asia/Bangkok': 'TH',
  'Asia/Manila': 'PH',
  'Asia/Tokyo': 'JP',
  'Asia/Seoul': 'KR',
  'Asia/Shanghai': 'CN',
  'Europe/London': 'GB',
  'Europe/Berlin': 'DE',
  'Europe/Paris': 'FR',
  'Europe/Rome': 'IT',
  'Europe/Madrid': 'ES',
  'Europe/Istanbul': 'TR',
  'Europe/Moscow': 'RU',
  'Africa/Cairo': 'EG',
  'Africa/Lagos': 'NG',
  'America/Sao_Paulo': 'BR',
  'Australia/Sydney': 'AU',
};

export function detectDialCode() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const fromTz = tz && TZ_TO_COUNTRY[tz];
    if (fromTz) {
      const hit = COUNTRY_CODES.find((c) => c.code === fromTz);
      if (hit) return hit.dial;
    }
    if (tz && tz.startsWith('America/')) return '+1';
  } catch {}
  try {
    const lang = (navigator.language || '').toUpperCase();
    const region = lang.split('-')[1];
    if (region) {
      const hit = COUNTRY_CODES.find((c) => c.code === region);
      if (hit) return hit.dial;
    }
  } catch {}
  return '+880';
}

export function combinePhone(dialCode, rawLocal) {
  const s = String(rawLocal || '').trim();
  if (s.startsWith('+')) return s; // user explicitly entered full international number
  let digits = s.replace(/[^0-9]/g, '');
  if (digits.startsWith('0')) digits = digits.replace(/^0+/, '');
  return `${dialCode || '+880'}${digits}`;
}
