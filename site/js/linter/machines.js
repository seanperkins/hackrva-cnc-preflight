export const INCH_TO_MM = 25.4;

export function toMm(value, units = 'mm') {
  return units === 'inch' ? value * INCH_TO_MM : value;
}

export function fromMm(valueMm, units = 'mm') {
  return units === 'inch' ? valueMm / INCH_TO_MM : valueMm;
}

export function formatLength(valueMm, units = 'mm', decimals = null) {
  const value = fromMm(valueMm, units);
  const d = decimals ?? (units === 'inch' ? 3 : 2);
  const suffix = units === 'inch' ? 'in' : 'mm';
  return `${value.toFixed(d)} ${suffix}`;
}

export function formatFeed(feedMmMin, units = 'mm') {
  const value = fromMm(feedMmMin, units);
  const d = units === 'inch' ? 1 : 0;
  const suffix = units === 'inch' ? 'in/min' : 'mm/min';
  return `${value.toFixed(d)} ${suffix}`;
}

export const GRBL_UNSUPPORTED_CODES = Object.freeze([
  'M6',
  'G41',
  'G42',
  'G43',
  'G81',
  'G82',
  'G83',
  'G84',
  'G85',
  'G86',
  'G87',
  'G88',
  'G89',
  'G98',
  'G99',
]);

export const MACHINES = Object.freeze({
  'avid-pro6096': Object.freeze({
    id: 'avid-pro6096',
    name: 'HackRVA Avid CNC PRO6096 (Mach4)',
    shortName: 'Avid PRO6096 (Mach4)',
    controller: 'mach4',
    defaultUnits: 'inch',
    travelMm: Object.freeze({ x: 1524, y: 2438.4, z: 203.2 }),
    rpmMin: 6000,
    rpmMax: 24000,
    maxFeedMmMin: 15240,
    maxRapidMmMin: 25400,
    maxPlungeMmMin: 1524,
    defaultSpoilboardAllowanceMm: 0.508,
    defaultSafeZMm: 6.35,
    unsupportedCodes: Object.freeze([]),
    notes: '60 × 96 × 8 in bed, 2.2–4 kW spindle, Mach4 controller.',
  }),
  'xcarve': Object.freeze({
    id: 'xcarve',
    name: 'HackRVA X-Carve (GRBL)',
    shortName: 'X-Carve (GRBL)',
    controller: 'grbl',
    defaultUnits: 'mm',
    travelMm: Object.freeze({ x: 750, y: 750, z: 65 }),
    variants: Object.freeze({
      '750': Object.freeze({ label: '750 × 750 × 65 mm', x: 750, y: 750, z: 65 }),
      '1000': Object.freeze({ label: '1000 × 1000 × 65 mm', x: 1000, y: 1000, z: 65 }),
    }),
    defaultVariant: '750',
    rpmMin: 10000,
    rpmMax: 30000,
    maxFeedMmMin: 5000,
    maxRapidMmMin: 8000,
    maxPlungeMmMin: 500,
    defaultSpoilboardAllowanceMm: 0.5,
    defaultSafeZMm: 5,
    unsupportedCodes: GRBL_UNSUPPORTED_CODES,
    notes: 'GRBL 1.1 controller. No tool-changer M6, canned cycles, or cutter comp.',
  }),
});

export function getMachineList() {
  return Object.values(MACHINES);
}

export function resolveMachine(machineId, overrides = {}) {
  const base = MACHINES[machineId] ?? MACHINES['avid-pro6096'];
  const variantKey = overrides.variant && base.variants?.[overrides.variant]
    ? overrides.variant
    : base.defaultVariant;
  const variant = variantKey ? base.variants?.[variantKey] : null;

  const baseTravel = variant
    ? { x: variant.x, y: variant.y, z: variant.z }
    : { ...base.travelMm };

  return {
    ...base,
    variant: variantKey ?? null,
    travelMm: {
      x: finiteOr(overrides.travelXMm, baseTravel.x),
      y: finiteOr(overrides.travelYMm, baseTravel.y),
      z: finiteOr(overrides.travelZMm, baseTravel.z),
    },
    rpmMin: finiteOr(overrides.rpmMin, base.rpmMin),
    rpmMax: finiteOr(overrides.rpmMax, base.rpmMax),
    maxFeedMmMin: finiteOr(overrides.maxFeedMmMin, base.maxFeedMmMin),
    maxRapidMmMin: finiteOr(overrides.maxRapidMmMin, base.maxRapidMmMin),
    maxPlungeMmMin: finiteOr(overrides.maxPlungeMmMin, base.maxPlungeMmMin),
    defaultSpoilboardAllowanceMm: finiteOr(
      overrides.spoilboardAllowanceMm,
      base.defaultSpoilboardAllowanceMm,
    ),
    defaultSafeZMm: finiteOr(overrides.safeZMm, base.defaultSafeZMm),
  };
}

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}
