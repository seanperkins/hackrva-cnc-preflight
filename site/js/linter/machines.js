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
  'G52',
  'G54.1',
  'G59 P',
  'G59.1',
  'G59.2',
  'G59.3',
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
    maxRapidMmMin: 25400,
    maxPlungeMmMin: 1524,
    defaultSpoilboardAllowanceMm: 0.508,
    defaultSafeZMm: 6.35,
    unsupportedCodes: Object.freeze([]),
  }),
  'xcarve': Object.freeze({
    id: 'xcarve',
    name: 'HackRVA X-Carve (GRBL)',
    shortName: 'X-Carve (GRBL)',
    controller: 'grbl',
    defaultUnits: 'mm',
    travelMm: Object.freeze({ x: 750, y: 750, z: 65 }),
    variants: Object.freeze({
      '750': Object.freeze({ x: 750, y: 750, z: 65 }),
      '1000': Object.freeze({ x: 1000, y: 1000, z: 65 }),
    }),
    defaultVariant: '750',
    rpmMin: 10000,
    rpmMax: 30000,
    maxRapidMmMin: 8000,
    maxPlungeMmMin: 500,
    defaultSpoilboardAllowanceMm: 0.5,
    defaultSafeZMm: 5,
    unsupportedCodes: GRBL_UNSUPPORTED_CODES,
  }),
});

export function getMachineList() {
  return Object.values(MACHINES);
}

export function resolveMachine(machineId, overrides = {}) {
  const safeOverrides = overrides && typeof overrides === 'object' ? overrides : {};
  const base = typeof machineId === 'string' && Object.hasOwn(MACHINES, machineId)
    ? MACHINES[machineId]
    : MACHINES['avid-pro6096'];
  const variantKey =
    typeof safeOverrides.variant === 'string' &&
    base.variants &&
    Object.hasOwn(base.variants, safeOverrides.variant)
      ? safeOverrides.variant
      : base.defaultVariant;
  const variant = variantKey ? base.variants?.[variantKey] : null;

  const baseTravel = variant
    ? { x: variant.x, y: variant.y, z: variant.z }
    : { ...base.travelMm };

  return {
    ...base,
    travelMm: baseTravel,
    rpmMin: finiteOr(safeOverrides.rpmMin, base.rpmMin),
    rpmMax: finiteOr(safeOverrides.rpmMax, base.rpmMax),
    maxPlungeMmMin: finiteOr(safeOverrides.maxPlungeMmMin, base.maxPlungeMmMin),
  };
}

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}
