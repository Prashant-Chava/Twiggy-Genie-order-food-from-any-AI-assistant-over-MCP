import type { ModelMessage } from 'ai';
import { pool } from '../db/pool.js';
import { tightenDiet } from '../domain/diet.js';
import { ALLERGENS, type Allergen, type Diet, type UserProfile } from '../domain/schemas.js';

/** Tool calls and results of the previous turn; the browser only sends back plain text. */
export interface StoredTurn {
  userText: string;
  messages: ModelMessage[];
}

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

const ALLERGEN_WORDS: Array<[RegExp, Allergen[]]> = [
  [/^(peanuts?|groundnuts?)\b/, ['peanut']],
  [/^(tree[- ]?nuts?|almonds?|cashews?|walnuts?|pistachios?)\b/, ['tree_nut']],
  [/^nuts?\b/, ['peanut', 'tree_nut']],
  [/^(dairy|milk|lactose|cheese|butter|ghee|paneer)\b/, ['dairy']],
  [/^(gluten|wheat)\b/, ['gluten']],
  [/^(soy|soya)\b/, ['soy']],
  [/^eggs?\b/, ['egg']],
  [/^(shellfish|prawns?|shrimp|crab|lobster)\b/, ['shellfish']]
];
const CUE = /\b(?:no|without|allergic to|allergy to|allergies to|avoid|free of)\s+/g;
const SEPARATOR = /^\s*(?:,|and\b|or\b|&|\/)\s*(?:(?:also|no|any)\s+)?/;
const SUFFIX = /\b(peanut|tree[- ]?nut|nut|dairy|lactose|gluten|soy|soya|egg|shellfish)(?:[- ]free| allergy)\b|\b(eggless)\b/g;

function lookup(word: string): [Allergen[], number] | null {
  for (const [re, allergens] of ALLERGEN_WORDS) {
    const m = re.exec(word);
    if (m) return [allergens, m[0].length];
  }
  return null;
}

export function extractAllergensFromText(text: string): Allergen[] {
  const lower = text.toLowerCase();
  const found = new Set<Allergen>();

  // "allergic to peanuts, soy and dairy": keep reading the list after the cue.
  for (const cue of lower.matchAll(CUE)) {
    let rest = lower.slice(cue.index + cue[0].length).replace(/^any\s+/, '');
    for (;;) {
      const hit = lookup(rest);
      if (!hit) break;
      hit[0].forEach((a) => found.add(a));
      rest = rest.slice(hit[1]);
      const sep = SEPARATOR.exec(rest);
      if (!sep) break;
      rest = rest.slice(sep[0].length);
    }
  }
  for (const m of lower.matchAll(SUFFIX)) {
    lookup(m[2] ? 'egg' : m[1]!)?.[0].forEach((a) => found.add(a));
  }
  return ALLERGENS.filter((a) => found.has(a));
}

export function extractDietFromText(text: string): Diet | null {
  if (/\bjain\b/i.test(text)) return 'jain';
  if (/\b(i am|i'm|strictly|only)?\s*(vegetarian|veg only)\b/i.test(text) && !/\bnon[- ]?veg\b/i.test(text)) {
    return 'veg';
  }
  if (/\beggetarian\b/i.test(text)) return 'eggetarian';
  return null;
}

const AMOUNT = String.raw`\s*(?:₹|rs\.?|inr)?\s*(\d{1,3}(?:,\d{3})+|\d{2,6})`;
// "under 30 minutes" or "within 5 km" is not money.
const NOT_MONEY = String.raw`(?!\d|,\d|\s*(?:min|mins|minute|minutes|hour|hours|hr|hrs|km|kms|people|persons)\b)`;
const BUDGET_PATTERNS = [
  new RegExp(
    String.raw`\b(?:under|below|within|max|maximum|up ?to|budget(?:\s+limit)?(?:\s+(?:is|of|to|now))*)\s*[:=]?\s*(?:the\s+)?` +
      AMOUNT + NOT_MONEY,
    'i'
  ),
  new RegExp(AMOUNT + NOT_MONEY + String.raw`\s*(?:rupees\s+)?(?:is\s+(?:my\s+)?)?budget\b`, 'i')
];

export function extractBudgetFromText(text: string): number | null {
  for (const re of BUDGET_PATTERNS) {
    const m = re.exec(text);
    if (!m?.[1]) continue;
    const val = Number(m[1].replace(/,/g, ''));
    if (Number.isInteger(val) && val > 0) return val;
  }
  return null;
}

const DISQUALIFIER_RE = /\b(but|except|change|swap|remove|add|instead|wait|cancel|no|not|make it|less|more|only|hold)\b/i;
const YES_RE = /^(?:yes|yep|yeah|yup|confirm|confirmed|go ahead|proceed|place(?: the)? order|place it|ok|okay|sure|do it|yes please|yes,?\s*(?:please|confirm|go ahead|place (?:it|(?:the |my )?order)|order it))[.!?\s]*$/i;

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

  // Diet and allergies only ever tighten. A budget is the user's own spending choice,
  // so the latest amount they state replaces the earlier one.
  const nextBudget = extractBudgetFromText(userMessage) ?? session.session_budget;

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

export async function loadLastTurn(sessionId: string): Promise<StoredTurn | null> {
  const res = await pool.query<{ last_turn: StoredTurn | null }>(
    'SELECT last_turn FROM chat_sessions WHERE id = $1',
    [sessionId]
  );
  return res.rows[0]?.last_turn ?? null;
}

export async function saveLastTurn(sessionId: string, turn: StoredTurn): Promise<void> {
  await pool.query('UPDATE chat_sessions SET last_turn = $2::jsonb WHERE id = $1', [
    sessionId,
    JSON.stringify(turn)
  ]);
}
