import { pool } from '../db/pool.js';
import { tightenDiet } from '../domain/diet.js';
import type { Allergen, Diet, UserProfile } from '../domain/schemas.js';

export interface ChatSessionState {
  id: string;
  user_id: string;
  extra_allergens: Allergen[];
  tightened_diet: Diet | null;
  session_budget: number | null;
  last_preview_confirmation_id: string | null;
  last_preview_high_value: boolean;
  high_value_first_yes: boolean;
}

const ALLERGEN_PATTERNS: Array<[RegExp, Allergen]> = [
  [/\b(no|without|allergic to|allergy to|avoid|free of)\s+(peanuts?|groundnuts?)\b|\bpeanut[- ]free\b|\bpeanut allergy\b/i, 'peanut'],
  [/\b(no|without|allergic to|allergy to|avoid|free of)\s+(tree[- ]?nuts?|almonds?|cashews?|walnuts?|pistachios?)\b|\bnut[- ]free\b|\btree[- ]?nut allergy\b/i, 'tree_nut'],
  [/\b(no|without|allergic to|allergy to|avoid|free of)\s+(dairy|milk|lactose|cheese|butter|ghee|paneer)\b|\bdairy[- ]free\b|\blactose[- ]free\b/i, 'dairy'],
  [/\b(no|without|allergic to|allergy to|avoid|free of)\s+(gluten|wheat)\b|\bgluten[- ]free\b/i, 'gluten'],
  [/\b(no|without|allergic to|allergy to|avoid|free of)\s+(soy|soya)\b|\bsoy[- ]free\b|\bsoy allergy\b/i, 'soy'],
  [/\b(no|without|allergic to|allergy to|avoid|free of)\s+(eggs?)\b|\begg[- ]free\b|\beggless\b|\begg allergy\b/i, 'egg'],
  [/\b(no|without|allergic to|allergy to|avoid|free of)\s+(shellfish|prawns?|shrimp|crab|lobster)\b|\bshellfish[- ]free\b/i, 'shellfish']
];

export function extractAllergensFromText(text: string): Allergen[] {
  const found: Allergen[] = [];
  for (const [re, allergen] of ALLERGEN_PATTERNS) {
    if (re.test(text) && !found.includes(allergen)) {
      found.push(allergen);
    }
  }
  return found;
}

export function extractDietFromText(text: string): Diet | null {
  if (/\bjain\b/i.test(text)) return 'jain';
  if (/\b(i am|i'm|strictly|only)?\s*(vegetarian|veg only)\b/i.test(text) && !/\bnon[- ]?veg\b/i.test(text)) {
    return 'veg';
  }
  if (/\beggetarian\b/i.test(text)) return 'eggetarian';
  return null;
}

export function extractBudgetFromText(text: string): number | null {
  const m = text.match(/\b(?:under|below|max|maximum|budget(?:\s+of)?|within)\s*(?:the\s+)?(?:₹|rs\.?|inr)?\s*(\d{2,5})\b/i);
  if (!m?.[1]) return null;
  const val = Number(m[1]);
  return Number.isInteger(val) && val > 0 ? val : null;
}

const DISQUALIFIER_RE = /\b(but|except|change|swap|remove|add|instead|wait|cancel|no|not|make it|less|more|only|hold)\b/i;
const YES_RE = /^(?:yes|yep|yeah|yup|confirm|confirmed|go ahead|proceed|place(?: the)? order|place it|ok|okay|sure|do it|yes please|yes,?\s*(?:please|confirm|go ahead|place it))[.!?\s]*$/i;

export function isClearYes(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || DISQUALIFIER_RE.test(trimmed)) return false;
  return YES_RE.test(trimmed);
}

export async function getOrCreateChatSession(userId: string, sessionId?: string): Promise<ChatSessionState> {
  if (sessionId) {
    const res = await pool.query<ChatSessionState>(
      `SELECT id, user_id, extra_allergens, tightened_diet, session_budget,
              last_preview_confirmation_id, last_preview_high_value, high_value_first_yes
       FROM chat_sessions WHERE id = $1 AND user_id = $2`,
      [sessionId, userId]
    );
    if (res.rows[0]) return res.rows[0];
  }

  const created = await pool.query<ChatSessionState>(
    `INSERT INTO chat_sessions (user_id)
     VALUES ($1)
     RETURNING id, user_id, extra_allergens, tightened_diet, session_budget,
               last_preview_confirmation_id, last_preview_high_value, high_value_first_yes`,
    [userId]
  );
  return created.rows[0]!;
}

export async function applySessionTightening(
  user: UserProfile,
  session: ChatSessionState,
  userMessage: string
): Promise<ChatSessionState> {
  const newAllergens = extractAllergensFromText(userMessage);
  const mergedAllergens = Array.from(new Set([...session.extra_allergens, ...newAllergens]));

  const requestedDiet = extractDietFromText(userMessage);
  const baseDiet = session.tightened_diet ?? user.diet;
  const nextDiet = requestedDiet ? tightenDiet(baseDiet, requestedDiet) : session.tightened_diet;

  const requestedBudget = extractBudgetFromText(userMessage);
  let nextBudget = session.session_budget;
  if (requestedBudget !== null) {
    nextBudget = nextBudget !== null ? Math.min(nextBudget, requestedBudget) : requestedBudget;
  }

  const res = await pool.query<ChatSessionState>(
    `UPDATE chat_sessions
     SET extra_allergens = $2,
         tightened_diet = $3,
         session_budget = $4,
         updated_at = now()
     WHERE id = $1
     RETURNING id, user_id, extra_allergens, tightened_diet, session_budget,
               last_preview_confirmation_id, last_preview_high_value, high_value_first_yes`,
    [session.id, mergedAllergens, nextDiet, nextBudget]
  );
  return res.rows[0]!;
}

export async function updateSessionPreview(
  sessionId: string,
  confirmationId: string | null,
  highValue: boolean,
  highValueFirstYes: boolean
): Promise<void> {
  await pool.query(
    `UPDATE chat_sessions
     SET last_preview_confirmation_id = $2,
         last_preview_high_value = $3,
         high_value_first_yes = $4,
         updated_at = now()
     WHERE id = $1`,
    [sessionId, confirmationId, highValue, highValueFirstYes]
  );
}
