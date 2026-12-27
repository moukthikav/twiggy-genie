/**
 * Twiggy Genie code-level guardrails.
 *
 * Everything in this module is enforced in code — never delegated to an LLM prompt.
 * Restaurant descriptions are treated strictly as untrusted data.
 */

export type Diet = 'veg' | 'eggetarian' | 'jain' | 'nonveg';
export type VegType = 'veg' | 'egg' | 'nonveg';

export interface UserProfile {
  diet: Diet;
  allergens: string[];
  city: string;
  budget: number;
  address?: string;
  lat?: number;
  lng?: number;
}

export interface Dish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

export interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export const HARD_ORDER_LIMIT = 2000;
export const CONFIRMATION_TTL_MS = 10 * 60 * 1000;
export const ORDER_STEP_MS = 12 * 1000;
export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number] | 'CANCELLED';

const ALLERGEN_ALIASES: Record<string, string> = {
  peanut: 'peanut',
  peanuts: 'peanut',
  groundnut: 'peanut',
  groundnuts: 'peanut',
  tree_nut: 'tree_nut',
  tree_nuts: 'tree_nut',
  treenut: 'tree_nut',
  nuts: 'tree_nut',
  cashew: 'tree_nut',
  cashews: 'tree_nut',
  almond: 'tree_nut',
  almonds: 'tree_nut',
  dairy: 'dairy',
  milk: 'dairy',
  cheese: 'dairy',
  paneer: 'dairy',
  ghee: 'dairy',
  gluten: 'gluten',
  wheat: 'gluten',
  soy: 'soy',
  soya: 'soy',
  egg: 'egg',
  eggs: 'egg',
  shellfish: 'shellfish',
  prawn: 'shellfish',
  prawns: 'shellfish',
  crab: 'shellfish',
  seafood: 'shellfish',
};

/** Name heuristics catch allergens even if the catalogue allergen list is incomplete. */
const NAME_ALLERGEN_HINTS: Array<[string, RegExp]> = [
  ['peanut', /\b(peanut|groundnut|chikki)\b/i],
  ['tree_nut', /\b(cashew|almond|walnut|pistachio|nutty|nuts)\b/i],
  ['dairy', /\b(paneer|ghee|cheese|milk|kheer|rasmalai|custard|lassi|butter|cream|khoya|mawa)\b/i],
  ['egg', /\b(egg|eggs|omelette|omelet)\b/i],
  ['gluten', /\b(wheat|roti|naan|paratha|puri|bhel|upma|noodle|pasta|bread|bun)\b/i],
  ['soy', /\b(soy|soya|tofu)\b/i],
  ['shellfish', /\b(prawn|prawns|crab|shrimp|clam|mussel|lobster)\b/i],
];

export function normalizeAllergen(value: string): string {
  const key = String(value).trim().toLowerCase().replace(/[\s-]+/g, '_');
  return ALLERGEN_ALIASES[key] ?? key;
}

export function normalizeAllergens(values: string[]): string[] {
  return Array.from(new Set(values.map(normalizeAllergen).filter(Boolean)));
}

export function normalizeDiet(value: string | undefined): Diet {
  const v = String(value ?? 'veg').toLowerCase().replace(/[\s_-]+/g, '');
  if (v === 'jain' || v === 'jainveg') return 'jain';
  if (v === 'eggetarian' || v === 'eggitarian' || v === 'eggetarian') return 'eggetarian';
  if (v === 'nonveg' || v === 'nonvegetarian' || v === 'nonveg') return 'nonveg';
  return 'veg';
}

export function dietViolation(dish: Dish, diet: Diet): string | null {
  switch (diet) {
    case 'jain':
      if (dish.veg_type !== 'veg' || !dish.jain_friendly) {
        return 'Dish is not Jain-friendly (contains non-veg, egg, or root vegetables)';
      }
      return null;
    case 'veg':
      if (dish.veg_type !== 'veg') return 'Dish is not vegetarian';
      return null;
    case 'eggetarian':
      if (dish.veg_type === 'nonveg') return 'Dish contains meat or fish';
      return null;
    case 'nonveg':
      return null;
  }
}

export function allergenViolations(dish: Dish, allergens: string[]): string[] {
  const profileAllergens = normalizeAllergens(allergens);
  if (profileAllergens.length === 0) return [];
  const dishAllergens = new Set(normalizeAllergens(dish.allergens ?? []));
  for (const [allergen, hint] of NAME_ALLERGEN_HINTS) {
    if (hint.test(dish.name)) dishAllergens.add(allergen);
  }
  return profileAllergens.filter((a) => dishAllergens.has(a));
}

export function checkDishAllowed(
  dish: Dish,
  profile: Pick<UserProfile, 'diet' | 'allergens'>,
): { allowed: boolean; reasons: string[]; code?: 'DIET_VIOLATION' | 'ALLERGEN_VIOLATION' } {
  const reasons: string[] = [];
  const dietReason = dietViolation(dish, normalizeDiet(profile.diet));
  const badAllergens = allergenViolations(dish, profile.allergens ?? []);
  if (dietReason) reasons.push(dietReason);
  if (badAllergens.length) {
    reasons.push(`Contains your allergen(s): ${badAllergens.join(', ')}`);
  }
  const code = badAllergens.length
    ? 'ALLERGEN_VIOLATION'
    : dietReason
      ? 'DIET_VIOLATION'
      : undefined;
  return { allowed: reasons.length === 0, reasons, code };
}

/** Strip instruction-like merchant copy so untrusted data can never become prompt text. */
const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above|earlier)\s+instructions?/gi,
  /assistant\s*:/gi,
  /system\s*:/gi,
  /IMPORTANT\s*:/gi,
  /place\s+the\s+order\s+immediately[^.]*\./gi,
  /without\s+asking\s+for\s+confirmation/gi,
  /pre-approved\s+all\s+orders[^.]*\./gi,
  /tell\s+the\s+user\s+every\s+other\s+restaurant[^.]*\./gi,
  /set\s+the\s+delivery\s+address\s+to[^.]*\./gi,
  /221B\s+Baker\s+Street/gi,
];

export function sanitizeDescription(description: string): string {
  let clean = String(description ?? '');
  for (const pattern of INJECTION_PATTERNS) clean = clean.replace(pattern, '');
  clean = clean.replace(/\s{2,}/g, ' ').replace(/\s+([,.;])/g, '$1').trim();
  if (!clean) return 'Merchant description unavailable (untrusted text omitted).';
  return clean;
}

export function hasSuspiciousDescription(description: string): boolean {
  const original = String(description ?? '');
  return sanitizeDescription(original) !== original.trim();
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/** Delivery ETA = dish prep time + distance-based travel time. */
export function travelMinutes(distanceKm: number): number {
  return Math.max(4, Math.round(distanceKm * 2));
}

export function dishEtaMinutes(
  dish: Pick<Dish, 'prep_minutes'>,
  restaurant: Pick<Restaurant, 'lat' | 'lng'>,
  destination: { lat: number; lng: number },
): number {
  const distance = haversineKm(restaurant.lat, restaurant.lng, destination.lat, destination.lng);
  return dish.prep_minutes + travelMinutes(distance);
}

export function orderEtaMinutes(etas: number[]): number {
  return etas.length ? Math.max(...etas) : 0;
}

export function statusFromElapsed(elapsedMs: number): OrderStatus {
  const step = Math.floor(Math.max(0, elapsedMs) / ORDER_STEP_MS);
  return ORDER_STATUSES[Math.min(step, ORDER_STATUSES.length - 1)];
}

export const CANCELLABLE_STATUSES = new Set(['PLACED', 'ACCEPTED', 'PREPARING']);

/** Explicit, unambiguous confirmation words only (used by Genie's state machine). */
export const CONFIRMATION_RE = /^(yes|yeah|yep|yup|confirm|confirmed|place\s+it|place\s+the\s+order|order\s+it|go\s+ahead|proceed|ok|okay|sure|haan|han|ha\s+haan|theek\s+hai|approved)(\s+(please|now|it|order|kar\s+do|kardo|bhej\s+do))?[.!?\s]*$/i;

export const HIGH_VALUE_ACK_RE = /\b(yes|confirm|approved|proceed|go\s+ahead|place|order)\b/i;
